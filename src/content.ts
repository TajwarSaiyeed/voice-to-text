import {
  BRIDGE_SOURCE,
  isBridgeMessage,
  sendToBackground,
  transcribeInBackground,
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

function requestAudioData(afterCount: number): Promise<AudioDataResult> {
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
    });
  });
}

function waitForPlayback(countBefore: number, playBtn: HTMLElement): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      resolve(false);
    }, CAPTURE_TIMEOUT_MS);

    function onMessage(event: MessageEvent<unknown>): void {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (!isBridgeMessage(event.data)) return;
      if (event.data.type !== 'AUDIO_CAPTURED' || event.data.count <= countBefore) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(true);
    }

    window.addEventListener('message', onMessage);
    playBtn.click();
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

function renderLoading(panel: HTMLDivElement, text: string): void {
  panel.hidden = false;
  panel.className = 'vtt-panel vtt-panel-loading';
  panel.replaceChildren();

  const status = document.createElement('div');
  status.className = 'vtt-status';
  status.textContent = text;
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
  // After the extension is reloaded or updated, this old content script stays on the
  // page but loses its connection to the extension until the tab is refreshed.
  if (!chrome.runtime?.id) {
    renderError(panel, 'The extension was updated. Refresh this WhatsApp tab to use it.', false);
    return;
  }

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
  renderLoading(panel, 'Reading voice note...');

  try {
    const countBefore = await getCapturedCount();
    const started = await waitForPlayback(countBefore, playBtn);
    postToInject({ source: BRIDGE_SOURCE, type: 'PAUSE_PLAYBACK', afterCount: countBefore });

    if (!started) {
      renderError(
        panel,
        'Voice note did not start playing. Try again, or upload the audio file from the extension popup.',
        false
      );
      return;
    }

    const audioData = await requestAudioData(countBefore);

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

    const response = await transcribeInBackground(
      audioData.audioBase64,
      audioData.mimeType || 'audio/ogg',
      (status) => renderLoading(panel, status)
    );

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
