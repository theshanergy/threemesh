import React from 'react'
import { Info, Layers, Palette, Camera, AlignLeft, ChevronLeft, ChevronRight, Spline, Brush, Package } from 'lucide-react'
import { EntityInfo } from '@/components/Panels/EntityInfo'
import { MaterialsPanel } from '@/components/Panels/MaterialsPanel'
import { TagsPanel } from '@/components/Panels/TagsPanel'
import { OutlinerPanel } from '@/components/Panels/OutlinerPanel'
import { ScenesPanel } from '@/components/Panels/ScenesPanel'
import { SoftenEdgesPanel } from '@/components/Panels/SoftenEdgesPanel'
import { StylesPanel } from '@/components/Panels/StylesPanel'
import { ComponentsPanel } from '@/components/Panels/ComponentsPanel'
import { useUIStore, type RightPanelTab } from '@/store/uiStore'

type PanelTab = RightPanelTab

interface TabButtonProps {
	id: PanelTab
	icon: React.ReactNode
	label: string
	active: boolean
	onClick: () => void
}

const TabButton: React.FC<TabButtonProps> = ({ icon, label, active, onClick }) => (
	<button
		className={`
      flex flex-col items-center justify-center gap-1 px-1 py-3 text-center w-full shrink-0
      transition-all duration-200 text-xs relative
      ${active ? 'text-accent-main bg-item-active' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}
    `}
		onClick={onClick}
		title={label}>
		{active && <div className='absolute left-0 top-0 bottom-0 w-0.5 bg-accent-main rounded-r-full' />}
		<span>{icon}</span>
		<span className='leading-none font-medium tracking-wide' style={{ fontSize: '9px' }}>
			{label}
		</span>
	</button>
)

/** Tab strip definition — one row per RightPanel tab (8 tabs as of P3.9). */
const TABS: Array<{ id: PanelTab; label: string; icon: React.ReactNode }> = [
	{ id: 'info', label: 'INFO', icon: <Info size={18} strokeWidth={1.5} /> },
	{ id: 'tags', label: 'TAGS', icon: <Layers size={18} strokeWidth={1.5} /> },
	{ id: 'materials', label: 'COLORS', icon: <Palette size={18} strokeWidth={1.5} /> },
	{ id: 'styles', label: 'STYLES', icon: <Brush size={18} strokeWidth={1.5} /> },
	{ id: 'components', label: 'COMPNTS', icon: <Package size={18} strokeWidth={1.5} /> },
	{ id: 'scenes', label: 'SCENES', icon: <Camera size={18} strokeWidth={1.5} /> },
	{ id: 'outliner', label: 'OUTLINE', icon: <AlignLeft size={18} strokeWidth={1.5} /> },
	{ id: 'soften', label: 'SOFTEN', icon: <Spline size={18} strokeWidth={1.5} /> },
]

export const RightPanel: React.FC = () => {
	// P3.1: the panel state lives in uiStore (single source of truth) so the
	// Window menu can focus tabs and reflect the active one with checkmarks.
	const { activeTab, collapsed } = useUIStore((s) => s.rightPanel)
	const setActiveTab = (tab: PanelTab) => useUIStore.getState().setRightPanelTab(tab)
	const setCollapsed = (c: boolean) => useUIStore.getState().setRightPanelCollapsed(c)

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

	if (collapsed) {
		return (
			<div className='flex flex-col items-center py-3 shrink-0 bg-panel-bg border-l border-panel-border z-40 shadow-glass' style={{ width: '36px' }}>
				<button
					className='text-text-muted hover:text-text-main p-1.5 rounded-md hover:bg-item-hover transition-colors'
					onClick={() => setCollapsed(false)}
					title='Expand panel'>
					<ChevronLeft size={16} />
				</button>
			</div>
		)
	}

	return (
		<div className='flex shrink-0 overflow-hidden bg-panel-bg border-l border-panel-border z-40 shadow-glass' style={{ width: '280px' }}>
			{/* Tab strip — 8 tabs; the list scrolls on short windows while the
			    collapse button stays pinned at the bottom (P3.8/P3.9). */}
			<div className='flex flex-col shrink-0 bg-item-hover border-r border-panel-border' style={{ width: '56px' }}>
				<div className='flex-1 min-h-0 overflow-y-auto flex flex-col'>
					{TABS.map((tab) => (
						<TabButton key={tab.id} id={tab.id} icon={tab.icon} label={tab.label} active={activeTab === tab.id} onClick={() => setActiveTab(tab.id)} />
					))}
				</div>
				<button
					className='flex items-center justify-center p-3 text-text-muted hover:text-text-main hover:bg-item-active transition-colors shrink-0'
					onClick={() => setCollapsed(true)}
					title='Collapse panel'>
					<ChevronRight size={18} strokeWidth={1.5} />
				</button>
			</div>

			{/* Panel content */}
			<div className='flex-1 overflow-y-auto bg-panel-bg'>{renderPanel()}</div>
		</div>
	)
}
