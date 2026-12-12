import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

export type ThemeMode = 'light' | 'dark';
export type DefaultLandingPage = 'home' | 'tasks' | 'conversations';
export type WorkspaceIntensity = 'light' | 'standard' | 'deep';

export interface WorkspacePrefs {
  readonly defaultLanding: DefaultLandingPage;
  readonly defaultIntensity: WorkspaceIntensity;
}

export interface ThemeContextValue {
  readonly theme: ThemeMode;
  readonly setTheme: (mode: ThemeMode) => void;
  readonly toggleTheme: () => void;
}

export interface WorkspacePrefsContextValue {
  readonly defaultLanding: DefaultLandingPage;
  readonly defaultIntensity: WorkspaceIntensity;
  readonly setDefaultLanding: (landing: DefaultLandingPage) => void;
  readonly setDefaultIntensity: (intensity: WorkspaceIntensity) => void;
}

const THEME_STORAGE_KEY = 'opc_console_theme';
const PREFS_STORAGE_KEY = 'opc_console_prefs';

const DEFAULT_PREFS: WorkspacePrefs = {
  defaultLanding: 'home',
  defaultIntensity: 'standard',
};

function isDefaultLandingPage(value: unknown): value is DefaultLandingPage {
  return value === 'home' || value === 'tasks' || value === 'conversations';
}

function isWorkspaceIntensity(value: unknown): value is WorkspaceIntensity {
  return value === 'light' || value === 'standard' || value === 'deep';
}

function readStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') {
    return 'light';
  }
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function writeStoredTheme(theme: ThemeMode): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota or restricted context exceptions
  }
}

function applyThemeToDocument(theme: ThemeMode): void {
  if (typeof document === 'undefined') {
    return;
  }
  const root = document.documentElement;
  root.classList.add('ds-theme-switching');
  root.dataset.theme = theme;
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        root.classList.remove('ds-theme-switching');
      });
    });
  } else {
    root.classList.remove('ds-theme-switching');
  }
}

function parseStoredPrefs(raw: string | null): WorkspacePrefs {
  if (raw === null || raw.trim().length === 0) {
    return DEFAULT_PREFS;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return DEFAULT_PREFS;
    }
    const candidate = parsed as Record<string, unknown>;
    const defaultLanding = isDefaultLandingPage(candidate['defaultLanding'])
      ? candidate['defaultLanding']
      : DEFAULT_PREFS.defaultLanding;
    const defaultIntensity = isWorkspaceIntensity(candidate['defaultIntensity'])
      ? candidate['defaultIntensity']
      : DEFAULT_PREFS.defaultIntensity;
    return { defaultLanding, defaultIntensity };
  } catch {
    return DEFAULT_PREFS;
  }
}

function readStoredPrefs(): WorkspacePrefs {
  if (typeof window === 'undefined') {
    return DEFAULT_PREFS;
  }
  try {
    return parseStoredPrefs(window.localStorage.getItem(PREFS_STORAGE_KEY));
  } catch {
    return DEFAULT_PREFS;
  }
}

function writeStoredPrefs(prefs: WorkspacePrefs): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or restricted context exceptions
  }
}

const ThemeContext = createContext<ThemeContextValue | null>(null);
const WorkspacePrefsContext = createContext<WorkspacePrefsContextValue | null>(null);

export interface ThemeProviderProps {
  readonly children: ReactNode;
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    const initial = readStoredTheme();
    applyThemeToDocument(initial);
    return initial;
  });

  const [prefs, setPrefsState] = useState<WorkspacePrefs>(() => readStoredPrefs());

  useEffect(() => {
    applyThemeToDocument(theme);
    writeStoredTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const handleStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) {
        const nextTheme: ThemeMode = event.newValue === 'dark' ? 'dark' : 'light';
        setThemeState(nextTheme);
      } else if (event.key === PREFS_STORAGE_KEY) {
        setPrefsState(parseStoredPrefs(event.newValue));
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const setTheme = useCallback((mode: ThemeMode) => {
    setThemeState(mode);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const setDefaultLanding = useCallback((defaultLanding: DefaultLandingPage) => {
    setPrefsState((prev) => {
      if (prev.defaultLanding === defaultLanding) {
        return prev;
      }
      const next: WorkspacePrefs = { ...prev, defaultLanding };
      writeStoredPrefs(next);
      return next;
    });
  }, []);

  const setDefaultIntensity = useCallback((defaultIntensity: WorkspaceIntensity) => {
    setPrefsState((prev) => {
      if (prev.defaultIntensity === defaultIntensity) {
        return prev;
      }
      const next: WorkspacePrefs = { ...prev, defaultIntensity };
      writeStoredPrefs(next);
      return next;
    });
  }, []);

  const themeValue = useMemo<ThemeContextValue>(
    () => ({
      theme,
      setTheme,
      toggleTheme,
    }),
    [theme, setTheme, toggleTheme],
  );

  const prefsValue = useMemo<WorkspacePrefsContextValue>(
    () => ({
      defaultLanding: prefs.defaultLanding,
      defaultIntensity: prefs.defaultIntensity,
      setDefaultLanding,
      setDefaultIntensity,
    }),
    [prefs.defaultLanding, prefs.defaultIntensity, setDefaultLanding, setDefaultIntensity],
  );

  return (
    <ThemeContext.Provider value={themeValue}>
      <WorkspacePrefsContext.Provider value={prefsValue}>
        {children}
      </WorkspacePrefsContext.Provider>
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (ctx === null) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}

export function useWorkspacePrefs(): WorkspacePrefsContextValue {
  const ctx = useContext(WorkspacePrefsContext);
  if (ctx === null) {
    throw new Error('useWorkspacePrefs must be used within a ThemeProvider');
  }
  return ctx;
}
