import { useCallback, useEffect, useState } from 'react';
import { readInitialDarkMode } from '../../services/preferences/documentTheme.ts';
import {
  readUiPreferences,
  UI_PREFERENCES_KEY,
} from '../../services/preferences/uiPreferencesStorage.ts';

export const useWorkspaceTheme = () => {
  const [isDarkMode, setDarkMode] = useState(readInitialDarkMode);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDarkMode);
  }, [isDarkMode]);

  const setIsDarkMode = useCallback((nextDarkMode: boolean) => {
    setDarkMode(nextDarkMode);
    const storage = globalThis.localStorage;
    storage.setItem(
      UI_PREFERENCES_KEY,
      JSON.stringify({ ...readUiPreferences(storage), isDarkMode: nextDarkMode })
    );
  }, []);

  return { isDarkMode, setIsDarkMode };
};
