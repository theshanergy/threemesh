import React, { useState } from 'react'
import { Info, Layers, Palette, Camera, AlignLeft, ChevronLeft, ChevronRight } from 'lucide-react'
import { EntityInfo } from '@/components/Panels/EntityInfo'
import { MaterialsPanel } from '@/components/Panels/MaterialsPanel'
import { TagsPanel } from '@/components/Panels/TagsPanel'
import { OutlinerPanel } from '@/components/Panels/OutlinerPanel'
import { ScenesPanel } from '@/components/Panels/ScenesPanel'

type PanelTab = 'info' | 'tags' | 'materials' | 'scenes' | 'outliner'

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
      flex flex-col items-center justify-center gap-1 px-1 py-3 text-center w-full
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

export const RightPanel: React.FC = () => {
	const [activeTab, setActiveTab] = useState<PanelTab>('info')
	const [collapsed, setCollapsed] = useState(false)

	const renderPanel = () => {
		switch (activeTab) {
			case 'info':
				return <EntityInfo />
			case 'tags':
				return <TagsPanel />
			case 'materials':
				return <MaterialsPanel />
			case 'scenes':
				return <ScenesPanel />
			case 'outliner':
				return <OutlinerPanel />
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
			{/* Tab strip */}
			<div className='flex flex-col shrink-0 bg-item-hover border-r border-panel-border' style={{ width: '56px' }}>
				<TabButton id='info' icon={<Info size={18} strokeWidth={1.5} />} label='INFO' active={activeTab === 'info'} onClick={() => setActiveTab('info')} />
				<TabButton id='tags' icon={<Layers size={18} strokeWidth={1.5} />} label='TAGS' active={activeTab === 'tags'} onClick={() => setActiveTab('tags')} />
				<TabButton
					id='materials'
					icon={<Palette size={18} strokeWidth={1.5} />}
					label='COLORS'
					active={activeTab === 'materials'}
					onClick={() => setActiveTab('materials')}
				/>
				<TabButton id='scenes' icon={<Camera size={18} strokeWidth={1.5} />} label='SCENES' active={activeTab === 'scenes'} onClick={() => setActiveTab('scenes')} />
				<TabButton
					id='outliner'
					icon={<AlignLeft size={18} strokeWidth={1.5} />}
					label='OUTLINE'
					active={activeTab === 'outliner'}
					onClick={() => setActiveTab('outliner')}
				/>
				<div className='flex-1' />
				<button
					className='flex items-center justify-center p-3 text-text-muted hover:text-text-main hover:bg-item-active transition-colors'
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
