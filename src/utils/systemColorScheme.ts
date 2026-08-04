export type SystemColorScheme = 'light' | 'dark'
export type BackgroundColorMode = SystemColorScheme | 'system'

export interface BackgroundColors {
	skyColor: string
	groundColor: string
}

export const DARK_BACKGROUND_COLORS: BackgroundColors = {
	skyColor: '#0e0e11',
	groundColor: '#161618',
}

export const LIGHT_BACKGROUND_COLORS: BackgroundColors = {
	skyColor: '#f4f7fb',
	groundColor: '#e5e9f0',
}

/** Read the browser/OS color preference, with the established dark palette as SSR fallback. */
export function getSystemColorScheme(): SystemColorScheme {
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark'
	return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

export function getSystemBackgroundColors(scheme: SystemColorScheme = getSystemColorScheme()): BackgroundColors {
	return scheme === 'light' ? LIGHT_BACKGROUND_COLORS : DARK_BACKGROUND_COLORS
}

export function getBackgroundColors(
	mode: BackgroundColorMode,
	systemScheme: SystemColorScheme = getSystemColorScheme(),
): BackgroundColors {
	return mode === 'system' ? getSystemBackgroundColors(systemScheme) : getSystemBackgroundColors(mode)
}
