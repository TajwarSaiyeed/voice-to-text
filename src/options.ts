import { removeEncryptedApiKey, saveEncryptedApiKey } from './crypto';
import { getElement } from './dom';
import {
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  getSettings,
  isStoredApiKey,
  sendToBackground,
} from './messages';

const form = getElement('settings-form', HTMLFormElement);
const apiKeyInput = getElement('api-key', HTMLInputElement);
const toggleVisibilityBtn = getElement('toggle-visibility', HTMLButtonElement);
const savedKeyStatus = getElement('saved-key-status', HTMLParagraphElement);
const testKeyBtn = getElement('test-key-btn', HTMLButtonElement);
const removeKeyBtn = getElement('remove-key-btn', HTMLButtonElement);
const modelInput = getElement('model', HTMLInputElement);
const translateToInput = getElement('translate-to', HTMLInputElement);
const modeSelect = getElement('mode', HTMLSelectElement);
const saveBtn = getElement('save-btn', HTMLButtonElement);
const statusMsg = getElement('status-msg', HTMLSpanElement);

function setStatus(text: string, tone: 'neutral' | 'success' | 'error' = 'neutral'): void {
  statusMsg.textContent = text;
  statusMsg.dataset.tone = tone;
}

function updateMaskedKeyDisplay(hasKey: boolean, last4: string): void {
  if (!hasKey) {
    savedKeyStatus.hidden = true;
    savedKeyStatus.textContent = '';
    removeKeyBtn.disabled = true;
    apiKeyInput.placeholder = 'Paste your Gemini API key';
    return;
  }

  const suffix = last4 ? `••••••••••••${last4}` : '••••••••••••';
  savedKeyStatus.textContent = `Saved key: ${suffix}`;
  savedKeyStatus.hidden = false;
  removeKeyBtn.disabled = false;
  apiKeyInput.placeholder = 'Enter a new key to replace the saved one';
}

async function loadSettings(): Promise<void> {
  const [settings, keyData] = await Promise.all([
    getSettings(),
    chrome.storage.local.get<Record<string, unknown>>({
      [STORAGE_KEYS.encryptedApiKey]: null,
      [STORAGE_KEYS.apiKeyLast4]: '',
    }),
  ]);

  const hasKey = isStoredApiKey(keyData[STORAGE_KEYS.encryptedApiKey]);
  const rawLast4 = keyData[STORAGE_KEYS.apiKeyLast4];
  updateMaskedKeyDisplay(hasKey, typeof rawLast4 === 'string' ? rawLast4 : '');

  modelInput.value = settings.model;
  translateToInput.value = settings.translateTo;
  modeSelect.value = settings.mode;
}

toggleVisibilityBtn.addEventListener('click', () => {
  const isHidden = apiKeyInput.type === 'password';
  apiKeyInput.type = isHidden ? 'text' : 'password';
  toggleVisibilityBtn.textContent = isHidden ? 'Hide' : 'Show';
});

testKeyBtn.addEventListener('click', async () => {
  const candidate = apiKeyInput.value.trim();
  testKeyBtn.disabled = true;
  setStatus('Testing API key...', 'neutral');

  try {
    const response = await sendToBackground({
      type: 'TEST_API_KEY',
      apiKey: candidate,
    });

    if (response.ok) {
      setStatus('API key is valid.', 'success');
    } else {
      setStatus(response.error, 'error');
    }
  } catch (err: unknown) {
    console.error('Test key failed:', err);
    setStatus('Could not test API key.', 'error');
  } finally {
    testKeyBtn.disabled = false;
  }
});

removeKeyBtn.addEventListener('click', async () => {
  removeKeyBtn.disabled = true;
  try {
    await removeEncryptedApiKey();
    apiKeyInput.value = '';
    apiKeyInput.type = 'password';
    toggleVisibilityBtn.textContent = 'Show';
    updateMaskedKeyDisplay(false, '');
    setStatus('Saved API key removed.', 'neutral');
  } catch (err: unknown) {
    console.error('Remove key failed:', err);
    setStatus('Could not remove API key.', 'error');
    removeKeyBtn.disabled = false;
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  saveBtn.disabled = true;
  setStatus('Saving...', 'neutral');

  try {
    const newKey = apiKeyInput.value.trim();
    const model = modelInput.value.trim() || DEFAULT_SETTINGS.model;
    const translateTo = translateToInput.value.trim();
    const mode = modeSelect.value === 'summary' ? 'summary' : 'transcript';

    modelInput.value = model;

    await chrome.storage.local.set({
      [STORAGE_KEYS.model]: model,
      [STORAGE_KEYS.translateTo]: translateTo,
      [STORAGE_KEYS.mode]: mode,
    });

    if (newKey) {
      const last4 = await saveEncryptedApiKey(newKey);
      apiKeyInput.value = '';
      apiKeyInput.type = 'password';
      toggleVisibilityBtn.textContent = 'Show';
      updateMaskedKeyDisplay(true, last4);
      setStatus('Settings and encrypted API key saved.', 'success');
    } else {
      const stored = await chrome.storage.local.get<Record<string, unknown>>(
        STORAGE_KEYS.encryptedApiKey
      );
      const hasKey = isStoredApiKey(stored[STORAGE_KEYS.encryptedApiKey]);
      setStatus(
        hasKey ? 'Settings saved.' : 'Settings saved. Add an API key to transcribe.',
        'success'
      );
    }
  } catch (err: unknown) {
    console.error('Save settings failed:', err);
    setStatus(
      err instanceof Error && err.message ? err.message : 'Could not save settings.',
      'error'
    );
  } finally {
    saveBtn.disabled = false;
  }
});

document.addEventListener('DOMContentLoaded', loadSettings);
