import { bytesToBase64 } from './base64';
import { getElement } from './dom';
import { STORAGE_KEYS, isStoredApiKey, transcribeInBackground } from './messages';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

const EXTENSION_MIME_MAP: Record<string, string> = {
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  webm: 'audio/webm',
  aac: 'audio/aac',
  flac: 'audio/flac',
};

const fileInput = getElement('file-input', HTMLInputElement);
const dropzone = getElement('dropzone', HTMLLabelElement);
const fileInfo = getElement('file-info', HTMLDivElement);
const fileNameEl = getElement('file-name', HTMLSpanElement);
const fileSizeEl = getElement('file-size', HTMLSpanElement);
const transcribeBtn = getElement('transcribe-btn', HTMLButtonElement);
const statusEl = getElement('status', HTMLDivElement);
const errorEl = getElement('error', HTMLDivElement);
const resultSection = getElement('result-section', HTMLElement);
const resultTextEl = getElement('result-text', HTMLDivElement);
const copyBtn = getElement('copy-btn', HTMLButtonElement);
const settingsBtn = getElement('settings-btn', HTMLButtonElement);
const missingKeyBanner = getElement('missing-key-banner', HTMLDivElement);
const addKeyBtn = getElement('add-key-btn', HTMLButtonElement);

let selectedFile: File | null = null;
let selectedMimeType = '';

function openSettings(): void {
  void chrome.runtime.openOptionsPage();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function inferMimeType(file: File): string {
  if (file.type && file.type.toLowerCase().startsWith('audio/')) {
    return file.type;
  }
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_MIME_MAP[ext] ?? '';
}

function showError(message: string): void {
  errorEl.textContent = message;
  errorEl.hidden = false;
}

function clearMessages(): void {
  errorEl.hidden = true;
  errorEl.textContent = '';
  statusEl.hidden = true;
  statusEl.textContent = '';
}

function handleFileSelection(file: File | null): void {
  clearMessages();
  resultSection.hidden = true;
  resultTextEl.textContent = '';
  selectedFile = null;
  selectedMimeType = '';
  transcribeBtn.disabled = true;

  if (!file) {
    fileInfo.hidden = true;
    return;
  }

  fileNameEl.textContent = file.name;
  fileSizeEl.textContent = formatBytes(file.size);
  fileInfo.hidden = false;

  const mimeType = inferMimeType(file);
  if (!mimeType) {
    showError(
      'Unsupported file type. Choose an audio file (OGG, Opus, MP3, M4A, WAV, or WebM).'
    );
    return;
  }

  if (file.size > MAX_FILE_BYTES) {
    showError(`File is ${formatBytes(file.size)}. Maximum inline limit is 20 MB.`);
    return;
  }

  if (file.size === 0) {
    showError('The selected audio file is empty.');
    return;
  }

  selectedFile = file;
  selectedMimeType = mimeType;
  transcribeBtn.disabled = false;
}

async function checkApiKeyPresence(): Promise<void> {
  const stored = await chrome.storage.local.get<Record<string, unknown>>(
    STORAGE_KEYS.encryptedApiKey
  );
  missingKeyBanner.hidden = isStoredApiKey(stored[STORAGE_KEYS.encryptedApiKey]);
}

settingsBtn.addEventListener('click', openSettings);
addKeyBtn.addEventListener('click', openSettings);

fileInput.addEventListener('change', () => {
  handleFileSelection(fileInput.files?.[0] ?? null);
});

dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropzone.classList.add('dropzone-active');
});

dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('dropzone-active');
});

dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropzone.classList.remove('dropzone-active');
  handleFileSelection(event.dataTransfer?.files[0] ?? null);
});

transcribeBtn.addEventListener('click', async () => {
  if (!selectedFile) return;

  clearMessages();
  resultSection.hidden = true;
  transcribeBtn.disabled = true;
  statusEl.textContent = 'Transcribing audio...';
  statusEl.hidden = false;

  try {
    const buffer = await selectedFile.arrayBuffer();
    const audioBase64 = bytesToBase64(new Uint8Array(buffer));

    const response = await transcribeInBackground(audioBase64, selectedMimeType, (status) => {
      statusEl.textContent = status;
    });

    statusEl.hidden = true;

    if (!response.ok) {
      showError(response.error);
      if (response.code === 'MISSING_KEY') {
        missingKeyBanner.hidden = false;
      }
      return;
    }

    resultTextEl.textContent = response.text;
    resultSection.hidden = false;
  } catch (err: unknown) {
    console.error('Popup transcription failed:', err);
    statusEl.hidden = true;
    showError('Could not read or transcribe the audio file.');
  } finally {
    transcribeBtn.disabled = !selectedFile;
  }
});

copyBtn.addEventListener('click', async () => {
  const text = resultTextEl.textContent;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copyBtn.textContent = 'Copied';
    setTimeout(() => {
      copyBtn.textContent = 'Copy';
    }, 1500);
  } catch (err: unknown) {
    console.error('Copy failed:', err);
  }
});

document.addEventListener('DOMContentLoaded', checkApiKeyPresence);
