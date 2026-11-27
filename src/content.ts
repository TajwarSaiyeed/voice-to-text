import {
  BRIDGE_SOURCE,
  isBridgeMessage,
  sendToBackground,
  type AudioDataResult,
  type BridgeMessage,
} from './messages';

// Update these selectors if WhatsApp Web changes its voice note play controls.
const VOICE_NOTE_PLAY_SELECTORS = [
  'button[aria-label="Play voice message"]',
  'button[aria-label*="Play voice" i]',
  'button[aria-label*="Play audio" i]',
  '[role="button"][aria-label*="Play voice" i]',
  'span[data-icon="audio-play"]',
  '[data-icon*="audio-play"]',
  '[data-icon*="ptt-play"]',
];

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const CAPTURE_TIMEOUT_MS = 8000;

type CaptureResult =
  | { captured: false }
  | { captured: true; fallbackUrl: string }
  | { captured: true; prefetched: AudioDataResult };

const transcriptCache = new Map<string, string>();
let nextRequestId = 1;
let scanScheduled = false;

function makeRequestId(): string {
  nextRequestId += 1;
  return `vtt-${Date.now()}-${nextRequestId}`;
}

function postToInject(msg: BridgeMessage): void {
  window.postMessage(msg, window.location.origin);
}

function getCapturedCount(): Promise<number> {
  return new Promise((resolve) => {
    const requestId = makeRequestId();
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      resolve(0);
    }, 1500);

    function onMessage(event: MessageEvent<unknown>): void {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (!isBridgeMessage(event.data)) return;
      const data = event.data;
      if (data.type !== 'COUNT' || data.requestId !== requestId) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.count);
    }

    window.addEventListener('message', onMessage);
    postToInject({ source: BRIDGE_SOURCE, type: 'GET_COUNT', requestId });
  });
}

function requestAudioData(afterCount: number, fallbackUrl = ''): Promise<AudioDataResult> {
  return new Promise((resolve) => {
    const requestId = makeRequestId();
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'Timed out reading audio data from page.' });
    }, 5000);

    function onMessage(event: MessageEvent<unknown>): void {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (!isBridgeMessage(event.data)) return;
      const data = event.data;
      if (data.type !== 'AUDIO_DATA' || data.requestId !== requestId) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data);
    }

    window.addEventListener('message', onMessage);
    postToInject({
      source: BRIDGE_SOURCE,
      type: 'GET_AUDIO',
      requestId,
      afterCount,
      fallbackUrl,
    });
  });
}

function findPlayingBlobUrl(): string {
  for (const audio of document.querySelectorAll('audio')) {
    if (!audio.paused && audio.src.startsWith('blob:')) {
      return audio.src;
    }
  }
  return '';
}

function waitForCapturedAudio(countBefore: number, playBtn: HTMLElement): Promise<CaptureResult> {
  return new Promise((resolve) => {
    let settled = false;

    function finish(result: CaptureResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearInterval(fallbackTimer);
      window.removeEventListener('message', onMessage);
      resolve(result);
    }

    function onMessage(event: MessageEvent<unknown>): void {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (!isBridgeMessage(event.data)) return;
      const data = event.data;
      if (data.type === 'AUDIO_CAPTURED' && data.count > countBefore) {
        finish({ captured: true, fallbackUrl: data.url });
      }
    }

    async function probePlayingAudio(): Promise<void> {
      if (settled) return;
      const playingUrl = findPlayingBlobUrl();
      if (!playingUrl) return;
      const probe = await requestAudioData(countBefore, playingUrl);
      if (probe.ok) {
        finish({ captured: true, prefetched: probe });
      }
    }

    window.addEventListener('message', onMessage);

    // If this voice note was already played earlier in the session, WhatsApp may reuse
    // its existing blob: URL without calling URL.createObjectURL again.
    const fallbackTimer = setInterval(() => {
      void probePlayingAudio();
    }, 450);

    const timeoutTimer = setTimeout(() => {
      finish({ captured: false });
    }, CAPTURE_TIMEOUT_MS);

    playBtn.click();

    // Re-check quickly in case click synchronously triggered an existing <audio> element.
    setTimeout(() => {
      void probePlayingAudio();
    }, 250);
  });
}

function pausePlayback(messageEl: Element): void {
  const pauseTarget = messageEl.querySelector(
    'button[aria-label*="Pause" i], [role="button"][aria-label*="Pause" i], span[data-icon*="audio-pause"], [data-icon*="pause"]'
  );
  if (pauseTarget) {
    const btn = pauseTarget.closest('button, [role="button"]') ?? pauseTarget;
    if (btn instanceof HTMLElement) {
      btn.click();
    }
  }

  document.querySelectorAll('audio').forEach((audio) => {
    if (!audio.paused) {
      audio.pause();
    }
  });
}

function findPlayButton(messageEl: Element, matchedEl: Element): HTMLElement | null {
  const explicit = messageEl.querySelector(
    'button[aria-label*="Play" i], [role="button"][aria-label*="Play" i]'
  );
  if (explicit instanceof HTMLElement) return explicit;

  const iconPlay = messageEl.querySelector('[data-icon*="audio-play"], [data-icon*="ptt-play"]');
  if (iconPlay) {
    const btn = iconPlay.closest('button, [role="button"]') ?? iconPlay;
    return btn instanceof HTMLElement ? btn : null;
  }

  const fallback = matchedEl.closest('button, [role="button"]');
  return fallback instanceof HTMLElement ? fallback : null;
}

function findInsertionTarget(playBtn: HTMLElement, messageEl: Element): Element | null {
  const testIdPlayer = playBtn.closest('[data-testid*="audio"], [data-testid*="ptt"]');
  if (testIdPlayer && messageEl.contains(testIdPlayer) && testIdPlayer !== messageEl) {
    return testIdPlayer;
  }

  let current: Element = playBtn;
  while (current.parentElement && current.parentElement !== messageEl) {
    const parent = current.parentElement;
    if (parent.children.length >= 2) {
      return parent;
    }
    current = parent;
  }
  return null;
}

function getMessageKey(messageEl: Element): string | null {
  const dataId = messageEl.getAttribute('data-id');
  if (dataId) return dataId;
  return messageEl.closest('[data-id]')?.getAttribute('data-id') ?? null;
}

function createResultPanel(): HTMLDivElement {
  const panel = document.createElement('div');
  panel.className = 'vtt-panel';
  panel.hidden = true;
  return panel;
}

function renderLoading(panel: HTMLDivElement): void {
  panel.hidden = false;
  panel.className = 'vtt-panel vtt-panel-loading';
  panel.replaceChildren();

  const status = document.createElement('div');
  status.className = 'vtt-status';
  status.textContent = 'Transcribing voice note...';
  panel.appendChild(status);
}

function renderError(panel: HTMLDivElement, message: string, showSettingsLink: boolean): void {
  panel.hidden = false;
  panel.className = 'vtt-panel vtt-panel-error';
  panel.replaceChildren();

  const msgEl = document.createElement('div');
  msgEl.className = 'vtt-error-text';
  msgEl.textContent = message;
  panel.appendChild(msgEl);

  const actions = document.createElement('div');
  actions.className = 'vtt-panel-actions';

  if (showSettingsLink) {
    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'vtt-action-btn vtt-action-primary';
    settingsBtn.textContent = 'Open settings';
    settingsBtn.addEventListener('click', () => {
      void sendToBackground({ type: 'OPEN_OPTIONS' });
    });
    actions.appendChild(settingsBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'vtt-action-btn';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => {
    panel.hidden = true;
  });
  actions.appendChild(closeBtn);

  panel.appendChild(actions);
}

function renderTranscript(panel: HTMLDivElement, text: string): void {
  panel.hidden = false;
  panel.className = 'vtt-panel';
  panel.replaceChildren();

  const textEl = document.createElement('div');
  textEl.className = 'vtt-text';
  textEl.setAttribute('dir', 'auto');
  textEl.textContent = text;
  panel.appendChild(textEl);

  const actions = document.createElement('div');
  actions.className = 'vtt-panel-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'vtt-action-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    } catch (err: unknown) {
      console.error('Clipboard write failed:', err);
    }
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'vtt-action-btn';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => {
    panel.hidden = true;
  });

  actions.appendChild(copyBtn);
  actions.appendChild(closeBtn);
  panel.appendChild(actions);
}

async function handleTranscribeClick(
  messageEl: Element,
  btn: HTMLButtonElement,
  panel: HTMLDivElement
): Promise<void> {
  const messageKey = getMessageKey(messageEl);
  const cached = messageKey ? transcriptCache.get(messageKey) : undefined;
  if (cached !== undefined) {
    renderTranscript(panel, cached);
    return;
  }

  const playBtn = findPlayButton(messageEl, btn);
  if (!playBtn) {
    renderError(panel, 'Could not find the play button for this voice note.', false);
    return;
  }

  btn.disabled = true;
  renderLoading(panel);

  try {
    const countBefore = await getCapturedCount();
    const captureResult = await waitForCapturedAudio(countBefore, playBtn);
    pausePlayback(messageEl);

    if (!captureResult.captured) {
      renderError(
        panel,
        'Could not capture voice note audio. Try playing it once, or upload the audio file via the extension popup.',
        false
      );
      return;
    }

    const audioData =
      'prefetched' in captureResult
        ? captureResult.prefetched
        : await requestAudioData(countBefore, captureResult.fallbackUrl);

    if (!audioData.ok) {
      renderError(panel, audioData.error, false);
      return;
    }

    if (!audioData.audioBase64) {
      renderError(panel, 'Could not extract audio data from the voice note.', false);
      return;
    }

    const approxBytes = Math.floor((audioData.audioBase64.length * 3) / 4);
    if (approxBytes > MAX_AUDIO_BYTES) {
      renderError(panel, 'Voice note exceeds the 20 MB inline transcription limit.', false);
      return;
    }

    const response = await sendToBackground({
      type: 'TRANSCRIBE_AUDIO',
      audioBase64: audioData.audioBase64,
      mimeType: audioData.mimeType || 'audio/ogg',
    });

    if (!response.ok) {
      renderError(panel, response.error, response.code === 'MISSING_KEY');
      return;
    }

    if (messageKey) {
      transcriptCache.set(messageKey, response.text);
    }
    renderTranscript(panel, response.text);
  } catch (err: unknown) {
    console.error('Voice note transcription error:', err);
    renderError(panel, 'Unexpected error while transcribing voice note.', false);
  } finally {
    btn.disabled = false;
  }
}

function attachControls(matchedEl: Element): void {
  if (matchedEl.closest('footer, [contenteditable="true"]')) return;

  const messageEl = matchedEl.closest('[data-id]');
  if (!messageEl || messageEl.querySelector('.vtt-container')) return;

  const playBtn = findPlayButton(messageEl, matchedEl);
  if (!playBtn) return;

  const container = document.createElement('div');
  container.className = 'vtt-container';

  const controls = document.createElement('div');
  controls.className = 'vtt-controls';

  const transcribeBtn = document.createElement('button');
  transcribeBtn.type = 'button';
  transcribeBtn.className = 'vtt-btn';
  transcribeBtn.textContent = 'Transcribe';

  const panel = createResultPanel();

  transcribeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    void handleTranscribeClick(messageEl, transcribeBtn, panel);
  });

  controls.appendChild(transcribeBtn);
  container.appendChild(controls);
  container.appendChild(panel);

  const insertionTarget = findInsertionTarget(playBtn, messageEl);
  if (insertionTarget) {
    insertionTarget.insertAdjacentElement('afterend', container);
  } else {
    messageEl.appendChild(container);
  }
}

function scanVoiceNotes(): void {
  const matches = document.querySelectorAll(VOICE_NOTE_PLAY_SELECTORS.join(', '));
  for (const el of matches) {
    attachControls(el);
  }
}

function scheduleScan(): void {
  if (scanScheduled) return;
  scanScheduled = true;
  requestAnimationFrame(() => {
    scanScheduled = false;
    scanVoiceNotes();
  });
}

const observer = new MutationObserver(() => {
  scheduleScan();
});

if (document.body) {
  observer.observe(document.body, { childList: true, subtree: true });
  scheduleScan();
}
