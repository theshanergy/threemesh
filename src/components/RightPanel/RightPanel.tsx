import React from 'react'
import {
	Info,
	Layers,
	Palette,
	Camera,
	AlignLeft,
	ChevronLeft,
	ChevronRight,
	Spline,
	Brush,
	Package,
} from 'lucide-react'
import { EntityInfo } from '@/components/Panels/EntityInfo'
import { MaterialsPanel } from '@/components/Panels/MaterialsPanel'
import { TagsPanel } from '@/components/Panels/TagsPanel'
import { OutlinerPanel } from '@/components/Panels/OutlinerPanel'
import { ScenesPanel } from '@/components/Panels/ScenesPanel'
import { SoftenEdgesPanel } from '@/components/Panels/SoftenEdgesPanel'
import { StylesPanel } from '@/components/Panels/StylesPanel'
import { ComponentsPanel } from '@/components/Panels/ComponentsPanel'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore, type RightPanelTab } from '@/store/uiStore'
import { RailIconButton } from '@/components/ui/RailIconButton'
import { RIGHT_OVERLAY_CARD_WIDTH, RIGHT_OVERLAY_GAP, RIGHT_OVERLAY_RAIL_WIDTH } from './layout'

/** The rail stays compact; labels are exposed through tooltips and accessible names. */
const TABS: Array<{ id: RightPanelTab; label: string; icon: React.ReactNode }> = [
	{ id: 'info', label: 'Entity Info', icon: <Info size={18} strokeWidth={1.5} /> },
	{ id: 'tags', label: 'Tags', icon: <Layers size={18} strokeWidth={1.5} /> },
	{ id: 'materials', label: 'Materials', icon: <Palette size={18} strokeWidth={1.5} /> },
	{ id: 'styles', label: 'Styles', icon: <Brush size={18} strokeWidth={1.5} /> },
	{ id: 'components', label: 'Components', icon: <Package size={18} strokeWidth={1.5} /> },
	{ id: 'scenes', label: 'Scenes', icon: <Camera size={18} strokeWidth={1.5} /> },
	{ id: 'outliner', label: 'Outliner', icon: <AlignLeft size={18} strokeWidth={1.5} /> },
	{ id: 'soften', label: 'Soften Edges', icon: <Spline size={18} strokeWidth={1.5} /> },
]

export const RightPanel: React.FC = () => {
	const { activeTab, collapsed } = useUIStore((s) => s.rightPanel)
	const open = !collapsed
	const documentVersion = useSceneStore(s => s.documentVersion)

	const handleTabClick = (tab: RightPanelTab) => {
		const store = useUIStore.getState()
		if (!store.rightPanel.collapsed && store.rightPanel.activeTab === tab) {
			store.setRightPanelCollapsed(true)
			return
		}
		store.setRightPanelTab(tab)
		store.setRightPanelCollapsed(false)
	}

	const renderPanel = () => {
		switch (activeTab) {
			case 'info':
				return <EntityInfo />
			case 'tags':
				return <TagsPanel />
			case 'materials':
				return <MaterialsPanel />
			case 'styles':
				return <StylesPanel />
			case 'components':
				return <ComponentsPanel />
			case 'scenes':
				return <ScenesPanel />
			case 'outliner':
				return <OutlinerPanel />
			case 'soften':
				return <SoftenEdgesPanel />
		}
	}

	return (
		<div className='pointer-events-none absolute inset-0'>
			{open && (
				<div
					className='panel-enter pointer-events-auto absolute top-0 max-h-full overflow-y-auto overflow-x-hidden rounded-lg border border-panel-border bg-panel-bg/95 shadow-xl backdrop-blur-md'
					style={{ width: RIGHT_OVERLAY_CARD_WIDTH, right: RIGHT_OVERLAY_RAIL_WIDTH + RIGHT_OVERLAY_GAP }}>
					<React.Fragment key={documentVersion}>{renderPanel()}</React.Fragment>
				</div>
			)}

			<aside
				className='pointer-events-auto absolute right-0 top-0 flex max-h-full w-12 flex-col rounded-lg border border-panel-border bg-panel-bg/95 p-1.5 shadow-xl backdrop-blur-md'
				aria-label='Inspector panels'>
				<div className='flex min-h-0 flex-1 flex-col items-center gap-0.5'>
					{TABS.map((tab) => (
						<RailIconButton
							key={tab.id}
							active={open && activeTab === tab.id}
							tooltip={tab.label}
							tooltipSide='left'
							title={open && activeTab === tab.id ? `Close ${tab.label}` : `Open ${tab.label}`}
							aria-label={open && activeTab === tab.id ? `Close ${tab.label}` : `Open ${tab.label}`}
							aria-pressed={open && activeTab === tab.id}
							onClick={() => handleTabClick(tab.id)}>
							{tab.icon}
						</RailIconButton>
					))}
				</div>

				<div className='mt-1.5 shrink-0 border-t border-panel-border pt-1.5'>
					<RailIconButton
						tooltip={open ? 'Close panel' : 'Open last panel'}
						tooltipSide='left'
						onClick={() => useUIStore.getState().setRightPanelCollapsed(open)}
						title={open ? 'Close panel' : 'Open last panel'}
						aria-label={open ? 'Close panel' : 'Open last panel'}>
						{open ? <ChevronRight size={17} strokeWidth={1.5} /> : <ChevronLeft size={17} strokeWidth={1.5} />}
					</RailIconButton>
				</div>
			</aside>
		</div>
	)
}
