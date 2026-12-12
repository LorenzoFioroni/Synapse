// The browser's passkey prompt (Touch ID, a password manager) can leave the installed app's window
// behind other windows or minimized once it closes, seen with Chrome's app windows on macOS. After
// each prompt, an app window that did not get the focus back asks the server to show it again; the
// server does so only on the computer running Synapse (backend/api/window.py).
import { api } from '../api.js';

/** Run ``ask`` (a ``navigator.credentials`` call), then bring the app window back if it went away. */
export async function passkeyPrompt<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } finally {
    if (matchMedia('(display-mode: standalone)').matches) {
      // the prompt may still be closing when its promise settles
      setTimeout(() => { if (!document.hasFocus()) api.showAppWindow().catch(() => {}); }, 400);
    }
  }
}
