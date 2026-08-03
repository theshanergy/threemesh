import React from 'react'
import { Modal } from '@/components/Modal'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { computeModelStatistics, purgeUnused } from '@/core/ModelInfo'
import { FILE_VERSION, FILE_FORMAT } from '@/core/fileFormat'
import { DEFAULT_UNITS, defaultUnitForSystem, IMPERIAL_UNITS, METRIC_UNITS } from '@/utils/units'
import type { LengthUnit, ModelUnits } from '@/types'

const UNIT_LABELS: Record<LengthUnit, string> = {
	ftin: 'Feet & Inches',
	in: 'Decimal Inches',
	ft: 'Decimal Feet',
	mm: 'Millimeters',
	cm: 'Centimeters',
	m: 'Meters',
}

const selectClass =
	'w-full text-xs bg-item-hover border border-panel-border text-text-main rounded-md px-2.5 py-1.5 focus:outline-none focus:border-accent-main transition-colors'

const SectionTitle: React.FC<{ children: React.ReactNode }> = ({ children }) => (
	<div className='text-[10px] font-semibold uppercase tracking-widest text-text-muted mb-2'>{children}</div>
)

/**
 * Window → Model Info (P3.7): Units (model setting — history + persist +
 * saved in the file), Statistics (+ Purge Unused) and File sections.
 */
export const ModelInfoDialog: React.FC = () => {
	const open = useUIStore((s) => s.modelInfoOpen)
	const fileName = useUIStore((s) => s.fileName)
	const model = useSceneStore((s) => s.model)
	// modelVersion subscription keeps statistics live while the dialog is open.
	useSceneStore((s) => s.modelVersion)

	if (!open) return null
	const close = () => useUIStore.getState().setModelInfoOpen(false)

	const units: ModelUnits = model.units ?? DEFAULT_UNITS
	const applyUnits = (next: ModelUnits) => {
		const s = useSceneStore.getState()
		s.setModelUnitsAction(next)
		s.pushToHistory('Change Units')
	}

	const stats = computeModelStatistics(model)
	const statRows: Array<[string, number]> = [
		['Faces', stats.faces],
		['Edges', stats.edges],
		['Vertices', stats.vertices],
		['Groups/Component instances', stats.instances],
		['Component definitions', stats.definitions],
		['Materials', stats.materials],
		['Tags', stats.tags],
		['Scenes', stats.scenes],
		['Annotations', stats.annotations],
		['Section planes', stats.sectionPlanes],
		['Guides', stats.guides],
	]

	const handlePurge = () => {
		const s = useSceneStore.getState()
		const result = purgeUnused(s.model)
		if (result.model === s.model) return
		s.applyModel(result.model)
		s.pushToHistory('Purge Unused')
	}

	return (
		<Modal title='Model Info' onClose={close}>
			<div className='px-4 py-4 space-y-5'>
				{/* Units */}
				<div>
					<SectionTitle>Units</SectionTitle>
					<div className='space-y-2'>
						<label className='block'>
							<span className='text-xs text-text-muted block mb-1'>System</span>
							<select
								className={selectClass}
								value={units.system}
								onChange={(e) => {
									const system = e.target.value as ModelUnits['system']
									if (system === units.system) return
									applyUnits({ ...units, system, lengthUnit: defaultUnitForSystem(system) })
								}}>
								<option value='imperial'>Imperial</option>
								<option value='metric'>Metric</option>
							</select>
						</label>
						<label className='block'>
							<span className='text-xs text-text-muted block mb-1'>Format</span>
							<select
								className={selectClass}
								value={units.lengthUnit}
								onChange={(e) => applyUnits({ ...units, lengthUnit: e.target.value as LengthUnit })}>
								{(units.system === 'metric' ? METRIC_UNITS : IMPERIAL_UNITS).map((u) => (
									<option key={u} value={u}>
										{UNIT_LABELS[u]}
									</option>
								))}
							</select>
						</label>
						<label className='block'>
							<span className='text-xs text-text-muted block mb-1'>Precision (decimal places)</span>
							<select
								className={selectClass}
								value={units.precision}
								onChange={(e) => applyUnits({ ...units, precision: parseInt(e.target.value, 10) })}>
								{[0, 1, 2, 3, 4].map((p) => (
									<option key={p} value={p}>
										{p === 0 ? '0 (whole units)' : `${(1 / Math.pow(10, p)).toFixed(p)}`}
									</option>
								))}
							</select>
						</label>
						<p className='text-[11px] text-text-muted leading-snug pt-1'>
							Model geometry is stored in inches internally; units affect display and typed measurements only.
						</p>
					</div>
				</div>

				{/* Statistics */}
				<div>
					<SectionTitle>Statistics</SectionTitle>
					<div className='rounded-md border border-panel-border overflow-hidden'>
						{statRows.map(([label, value]) => (
							<div
								key={label}
								className='flex justify-between items-center px-3 py-1.5 text-xs border-b border-panel-border/50 last:border-0 odd:bg-item-hover/40'>
								<span className='text-text-muted'>{label}</span>
								<span className='text-text-main font-mono'>{value}</span>
							</div>
						))}
					</div>
					<button
						className='mt-2 text-xs bg-item-hover border border-panel-border text-text-main rounded-md px-3 py-1.5 hover:bg-item-active hover:border-accent-main transition-colors'
						onClick={handlePurge}
						title='Remove unused component definitions, materials and tags'>
						Purge Unused
					</button>
				</div>

				{/* File */}
				<div>
					<SectionTitle>File</SectionTitle>
					<div className='rounded-md border border-panel-border overflow-hidden'>
						<div className='flex justify-between items-center px-3 py-1.5 text-xs border-b border-panel-border/50 odd:bg-item-hover/40'>
							<span className='text-text-muted'>Name</span>
							<span className='text-text-main font-mono truncate max-w-48' title={fileName}>
								{fileName}
							</span>
						</div>
						<div className='flex justify-between items-center px-3 py-1.5 text-xs'>
							<span className='text-text-muted'>Format</span>
							<span className='text-text-main font-mono'>
								{FILE_FORMAT} v{FILE_VERSION}
							</span>
						</div>
					</div>
				</div>
			</div>
		</Modal>
	)
}
