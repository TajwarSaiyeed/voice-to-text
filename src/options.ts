import { removeEncryptedApiKey, saveEncryptedApiKey } from './crypto';
import { getElement } from './dom';
import {
  DEFAULT_SETTINGS,
  KEY_STORAGE,
  PROVIDERS,
  PROVIDER_LABELS,
  STORAGE_KEYS,
  getSettings,
  hasAnyStoredApiKey,
  isProvider,
  isStoredApiKey,
  sendToBackground,
  type Provider,
} from './messages';

const form = getElement('settings-form', HTMLFormElement);
const providerSelect = getElement('provider', HTMLSelectElement);
const translateToInput = getElement('translate-to', HTMLInputElement);
const modeSelect = getElement('mode', HTMLSelectElement);
const saveBtn = getElement('save-btn', HTMLButtonElement);
const statusMsg = getElement('status-msg', HTMLSpanElement);

function setStatus(text: string, tone: 'neutral' | 'success' | 'error' = 'neutral'): void {
  statusMsg.textContent = text;
  statusMsg.dataset.tone = tone;
}

interface KeySection {
  provider: Provider;
  apiKeyInput: HTMLInputElement;
  toggleVisibilityBtn: HTMLButtonElement;
  savedKeyStatus: HTMLParagraphElement;
  testKeyBtn: HTMLButtonElement;
  removeKeyBtn: HTMLButtonElement;
  modelInput: HTMLInputElement;
}

function getKeySection(provider: Provider): KeySection {
  return {
    provider,
    apiKeyInput: getElement(`${provider}-api-key`, HTMLInputElement),
    toggleVisibilityBtn: getElement(`${provider}-toggle-visibility`, HTMLButtonElement),
    savedKeyStatus: getElement(`${provider}-saved-key-status`, HTMLParagraphElement),
    testKeyBtn: getElement(`${provider}-test-key-btn`, HTMLButtonElement),
    removeKeyBtn: getElement(`${provider}-remove-key-btn`, HTMLButtonElement),
    modelInput: getElement(`${provider}-model`, HTMLInputElement),
  };
}

const sections = PROVIDERS.map(getKeySection);

function updateMaskedKeyDisplay(section: KeySection, hasKey: boolean, last4: string): void {
  if (!hasKey) {
    section.savedKeyStatus.hidden = true;
    section.savedKeyStatus.textContent = '';
    section.removeKeyBtn.disabled = true;
    section.apiKeyInput.placeholder = `Paste your ${PROVIDER_LABELS[section.provider]} API key`;
    return;
  }

  const suffix = last4 ? `••••••••••••${last4}` : '••••••••••••';
  section.savedKeyStatus.textContent = `Saved key: ${suffix}`;
  section.savedKeyStatus.hidden = false;
  section.removeKeyBtn.disabled = false;
  section.apiKeyInput.placeholder = 'Enter a new key to replace the saved one';
}

function resetKeyInput(section: KeySection): void {
  section.apiKeyInput.value = '';
  section.apiKeyInput.type = 'password';
  section.toggleVisibilityBtn.textContent = 'Show';
}

function bindKeySection(section: KeySection): void {
  const name = PROVIDER_LABELS[section.provider];

  section.toggleVisibilityBtn.addEventListener('click', () => {
    const isHidden = section.apiKeyInput.type === 'password';
    section.apiKeyInput.type = isHidden ? 'text' : 'password';
    section.toggleVisibilityBtn.textContent = isHidden ? 'Hide' : 'Show';
  });

  section.testKeyBtn.addEventListener('click', async () => {
    section.testKeyBtn.disabled = true;
    setStatus(`Testing ${name} API key...`, 'neutral');
    try {
      const response = await sendToBackground({
        type: 'TEST_API_KEY',
        provider: section.provider,
        apiKey: section.apiKeyInput.value.trim(),
      });
      if (response.ok) {
        setStatus(`${name} API key is valid.`, 'success');
      } else {
        setStatus(response.error, 'error');
      }
    } catch (err: unknown) {
      console.error('Test key failed:', err);
      setStatus('Could not test API key.', 'error');
    } finally {
      section.testKeyBtn.disabled = false;
    }
  });

  section.removeKeyBtn.addEventListener('click', async () => {
    section.removeKeyBtn.disabled = true;
    try {
      await removeEncryptedApiKey(section.provider);
      resetKeyInput(section);
      updateMaskedKeyDisplay(section, false, '');
      setStatus(`Saved ${name} API key removed.`, 'neutral');
    } catch (err: unknown) {
      console.error('Remove key failed:', err);
      setStatus('Could not remove API key.', 'error');
      section.removeKeyBtn.disabled = false;
    }
  });
}

async function loadSettings(): Promise<void> {
  const keyStorageKeys = PROVIDERS.flatMap((p) => [KEY_STORAGE[p].encrypted, KEY_STORAGE[p].last4]);
  const [settings, keyData] = await Promise.all([
    getSettings(),
    chrome.storage.local.get<Record<string, unknown>>(keyStorageKeys),
  ]);

  for (const section of sections) {
    const keys = KEY_STORAGE[section.provider];
    const rawLast4 = keyData[keys.last4];
    updateMaskedKeyDisplay(
      section,
      isStoredApiKey(keyData[keys.encrypted]),
      typeof rawLast4 === 'string' ? rawLast4 : ''
    );
  }

  providerSelect.value = settings.provider;
  getKeySection('gemini').modelInput.value = settings.model;
  getKeySection('openrouter').modelInput.value = settings.openRouterModel;
  translateToInput.value = settings.translateTo;
  modeSelect.value = settings.mode;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  saveBtn.disabled = true;
  setStatus('Saving...', 'neutral');

  try {
    const [gemini, openrouter] = [getKeySection('gemini'), getKeySection('openrouter')];
    const provider = isProvider(providerSelect.value) ? providerSelect.value : DEFAULT_SETTINGS.provider;
    const model = gemini.modelInput.value.trim() || DEFAULT_SETTINGS.model;
    const openRouterModel =
      openrouter.modelInput.value.trim() || DEFAULT_SETTINGS.openRouterModel;
    const translateTo = translateToInput.value.trim();
    const mode = modeSelect.value === 'summary' ? 'summary' : 'transcript';

    gemini.modelInput.value = model;
    openrouter.modelInput.value = openRouterModel;

    await chrome.storage.local.set({
      [STORAGE_KEYS.provider]: provider,
      [STORAGE_KEYS.model]: model,
      [STORAGE_KEYS.openRouterModel]: openRouterModel,
      [STORAGE_KEYS.translateTo]: translateTo,
      [STORAGE_KEYS.mode]: mode,
    });

    const savedKeys: string[] = [];
    for (const section of sections) {
      const newKey = section.apiKeyInput.value.trim();
      if (!newKey) continue;
      const last4 = await saveEncryptedApiKey(section.provider, newKey);
      resetKeyInput(section);
      updateMaskedKeyDisplay(section, true, last4);
      savedKeys.push(PROVIDER_LABELS[section.provider]);
    }

    if (savedKeys.length > 0) {
      setStatus(`Settings and encrypted ${savedKeys.join(' and ')} key saved.`, 'success');
    } else {
      setStatus(
        (await hasAnyStoredApiKey())
          ? 'Settings saved.'
          : 'Settings saved. Add an API key to transcribe.',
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

sections.forEach(bindKeySection);
document.addEventListener('DOMContentLoaded', loadSettings);
