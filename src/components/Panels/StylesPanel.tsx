import React from 'react'
import { PanelContainer } from './PanelContainer'
import { useUIStore, DEFAULT_STYLE_SETTINGS } from '@/store/uiStore'
import type { RenderStyle, SceneStyleState } from '@/types'

/**
 * Styles panel (P3.8 — SketchUp's Styles/Display settings, "STYLES" tab):
 * - Face style: ALL render styles incl. the previously UI-unreachable
 *   Hidden Line and Monochrome (single uiStore.renderStyle source of truth —
 *   the View menu and this panel stay in sync automatically).
 * - Edge display: edges on/off (View → Edges) + edge color override.
 *   ANNOTATED SKIP: edge PROFILES (thicker silhouette edges) need per-edge
 *   screen-space silhouette detection in the renderer — deferred.
 * - Background: sky/ground colors driving the horizon shader uniforms, the
 *   renderer clear color and the ground plane material. Reset restores the
 *   defaults matched to the dark UI theme.
 * - Fog: THREE.FogExp2, sky-color-matched; the horizon quad (ShaderMaterial,
 *   fog: false) and helper/overlay materials are excluded.
 * - Sun & shadows: shadows toggle (View → Shadows) + sun azimuth/altitude
 *   sliders repositioning the directional light at a constant distance
 *   (~110); the shadow camera follows the light. Live update.
 *   ANNOTATED SKIP: shadow darkness — the ShadowMaterial opacity is shared
 *   with the ambient-light balance; a proper "Dark/Light" pair is deferred.
 *
 * All writes are VIEW settings (uiStore, persisted, no history entries).
 * Scenes capture them under includeStyle (SceneRecord.styleState).
 */

const FACE_STYLES: Array<[RenderStyle, string]> = [
	['shaded', 'Shaded'],
	['wireframe', 'Wireframe'],
	['hiddenLine', 'Hidden Line'],
	['monochrome', 'Monochrome'],
	['xray', 'X-Ray'],
	['colorbytag', 'Color by Tag'],
]

const rowClass = 'flex items-center justify-between gap-2'
const labelClass = 'text-xs text-text-main'
const colorClass = 'w-8 h-6 shrink-0 rounded-sm border border-panel-border cursor-pointer bg-transparent p-0'

const CheckRow: React.FC<{ label: string; checked: boolean; onChange: (v: boolean) => void }> = ({ label, checked, onChange }) => (
	<label className='flex items-center gap-2 text-xs text-text-main cursor-pointer select-none'>
		<input type='checkbox' checked={checked} className='accent-accent-main' onChange={(e) => onChange(e.target.checked)} />
		{label}
	</label>
)

const SliderRow: React.FC<{
	label: string
	value: number
	min: number
	max: number
	step: number
	display: string
	onChange: (v: number) => void
}> = ({ label, value, min, max, step, display, onChange }) => (
	<div>
		<div className='flex justify-between items-center mb-1'>
			<span className='text-xs text-text-muted'>{label}</span>
			<span className='text-xs text-text-main font-mono tabular-nums'>{display}</span>
		</div>
		<input
			type='range'
			min={min}
			max={max}
			step={step}
			value={value}
			className='w-full accent-accent-main'
			onChange={(e) => onChange(parseFloat(e.target.value))}
		/>
	</div>
)

export const StylesPanel: React.FC = () => {
	const renderStyle = useUIStore((s) => s.renderStyle)
	const viewOptions = useUIStore((s) => s.viewOptions)
	const style = useUIStore((s) => s.styleSettings)

	const setStyle = (updates: Partial<SceneStyleState>) => useUIStore.getState().setStyleSettings(updates)

	return (
		<div>
			{/* Face style */}
			<PanelContainer title='Face Style'>
				<div className='px-4 py-3 space-y-1.5'>
					{FACE_STYLES.map(([id, label]) => (
						<label key={id} className='flex items-center gap-2 text-xs text-text-main cursor-pointer select-none py-0.5'>
							<input
								type='radio'
								name='face-style'
								checked={renderStyle === id}
								className='accent-accent-main'
								onChange={() => useUIStore.getState().setRenderStyle(id)}
							/>
							{label}
						</label>
					))}
				</div>
			</PanelContainer>

			{/* Edge display. Edge PROFILES intentionally not offered (see header). */}
			<PanelContainer title='Edges'>
				<div className='px-4 py-3 space-y-3'>
					<CheckRow
						label='Display edges'
						checked={viewOptions.edgesVisible}
						onChange={(v) => useUIStore.getState().setViewOption('edgesVisible', v)}
					/>
					<div className={rowClass}>
						<span className={labelClass}>Edge color</span>
						<input
							type='color'
							value={style.edgeColor}
							className={colorClass}
							onChange={(e) => setStyle({ edgeColor: e.target.value })}
							title='Edge line color'
						/>
					</div>
				</div>
			</PanelContainer>

			{/* Background */}
			<PanelContainer title='Background'>
				<div className='px-4 py-3 space-y-3'>
					<div className={rowClass}>
						<span className={labelClass}>Sky</span>
						<input
							type='color'
							value={style.skyColor}
							className={colorClass}
							onChange={(e) => setStyle({ skyColor: e.target.value })}
							title='Sky color (above the horizon)'
						/>
					</div>
					<div className={rowClass}>
						<span className={labelClass}>Ground</span>
						<input
							type='color'
							value={style.groundColor}
							className={colorClass}
							onChange={(e) => setStyle({ groundColor: e.target.value })}
							title='Ground color (below the horizon)'
						/>
					</div>
					<button
						className='text-xs bg-item-hover border border-panel-border text-text-main rounded-md px-3 py-1.5 hover:bg-item-active hover:border-accent-main transition-colors'
						onClick={() =>
							setStyle({
								skyColor: DEFAULT_STYLE_SETTINGS.skyColor,
								groundColor: DEFAULT_STYLE_SETTINGS.groundColor,
							})
						}>
						Reset to defaults
					</button>
				</div>
			</PanelContainer>

			{/* Fog */}
			<PanelContainer title='Fog'>
				<div className='px-4 py-3 space-y-3'>
					<CheckRow label='Display fog' checked={style.fogEnabled} onChange={(v) => setStyle({ fogEnabled: v })} />
					<SliderRow
						label='Density'
						value={style.fogDensity}
						min={0}
						max={0.01}
						step={0.0002}
						display={`${Math.round((style.fogDensity / 0.01) * 100)}%`}
						onChange={(v) => setStyle({ fogDensity: v })}
					/>
					<p className='text-[10px] text-text-muted leading-snug'>Fog blends distant geometry into the sky color.</p>
				</div>
			</PanelContainer>

			{/* Sun & shadows. Shadow DARKNESS intentionally not offered (see header). */}
			<PanelContainer title='Sun & Shadows'>
				<div className='px-4 py-3 space-y-3'>
					<CheckRow
						label='Display shadows'
						checked={viewOptions.shadows}
						onChange={(v) => useUIStore.getState().setViewOption('shadows', v)}
					/>
					<SliderRow
						label='Sun azimuth'
						value={style.sunAzimuth}
						min={0}
						max={360}
						step={1}
						display={`${Math.round(style.sunAzimuth)}°`}
						onChange={(v) => setStyle({ sunAzimuth: v })}
					/>
					<SliderRow
						label='Sun altitude'
						value={style.sunAltitude}
						min={5}
						max={90}
						step={1}
						display={`${Math.round(style.sunAltitude)}°`}
						onChange={(v) => setStyle({ sunAltitude: v })}
					/>
				</div>
			</PanelContainer>
		</div>
	)
}
