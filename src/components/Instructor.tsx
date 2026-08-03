import React, { useState } from 'react'
import { GraduationCap, ChevronDown, ChevronUp, X } from 'lucide-react'
import { useToolStore } from '@/store/toolStore'
import { useUIStore } from '@/store/uiStore'
import type { ToolId } from '@/types'

/**
 * Instructor-lite (P3.10) — a small collapsible overlay card (bottom-right of
 * the viewport) showing the ACTIVE tool's name, terse usage steps and its
 * modifier keys. Content is a static per-tool record below; visibility is
 * persisted (uiStore.instructorVisible, Window → Instructor).
 */

interface ToolHelp {
	name: string
	lines: string[]
	modifiers?: string[]
}

const TOOL_HELP: Record<ToolId, ToolHelp> = {
	select: {
		name: 'Select',
		lines: ['Click an entity to select it.', 'Drag a box to select multiple.', 'Double-click a group/component to edit it.', 'Triple-click selects all connected.'],
		modifiers: ['Shift/Ctrl+click: add or remove', 'Esc: deselect / close group'],
	},
	eraser: {
		name: 'Eraser',
		lines: ['Click or drag across edges to erase.', 'Also erases guides, dimensions and instances.'],
		modifiers: ['Ctrl: soften/smooth', 'Shift: hide', 'Ctrl+Shift: unsoften'],
	},
	paint: {
		name: 'Paint Bucket',
		lines: ['Pick a material in the Materials panel.', 'Click a face to paint it.'],
	},
	line: {
		name: 'Line',
		lines: ['Click to start, click again for each segment.', 'Closing a loop creates a face.', 'Type a length + Enter for exact segments.'],
		modifiers: ['X/Y/Z or arrows: lock axis', 'Shift: lock current inference', 'Esc: cancel'],
	},
	freehand: {
		name: 'Freehand',
		lines: ['Press and drag to sketch a curve.', 'Release to commit; ends near the start weld closed.'],
	},
	arc: {
		name: '2 Point Arc',
		lines: ['Click the two chord endpoints.', 'Move to bow the arc, click to commit.', 'Type a bulge/length + Enter for exact values.'],
	},
	arccenter: {
		name: 'Arc',
		lines: ['Click the center, then the start point (radius).', 'Move to sweep, click to finish.', 'Type radius, then angle in degrees.'],
	},
	pie: {
		name: 'Pie',
		lines: ['Like Arc, but closes a filled wedge.', 'Center → start → sweep angle.'],
	},
	rectangle: {
		name: 'Rectangle',
		lines: ['Click two opposite corners.', 'Draws on the face under the first click (ground otherwise).', "Type 'width,depth' + Enter for exact size."],
	},
	rotatedrectangle: {
		name: 'Rotated Rectangle',
		lines: ['Click the first corner.', 'Click to set the base edge direction/length.', 'Click to set the width.'],
	},
	circle: {
		name: 'Circle',
		lines: ['Click the center, move, click for radius.', "Type a radius + Enter; 'Ns' sets segments."],
	},
	polygon: {
		name: 'Polygon',
		lines: ['Click the center, move, click for radius.', "Type a radius; 'Ns' sets the side count."],
	},
	pushpull: {
		name: 'Push/Pull',
		lines: ['Click a face, move to extrude, click to commit.', 'Type a distance + Enter for exact depth.', 'Double-click repeats the last distance.'],
		modifiers: ['Esc: cancel the extrusion'],
	},
	followme: {
		name: 'Follow Me',
		lines: ['Select a path of connected edges first.', 'Activate Follow Me, then click the profile face.', 'The profile sweeps along the path.'],
	},
	move: {
		name: 'Move',
		lines: ['Click a selection (or hover an entity) and move.', 'Click again to place.', 'Type a distance + Enter for exact moves.'],
		modifiers: ['Ctrl: copy', "Type 'Nx' or 'N/' after: arrays", 'X/Y/Z: lock axis'],
	},
	rotate: {
		name: 'Rotate',
		lines: ['Hover a face to set the protractor plane.', 'Click the center, click the start ray, rotate, click.', 'Type an angle in degrees for exact rotation.'],
		modifiers: ['Ctrl: copy-rotate', 'Shift: 15° snap'],
	},
	scale: {
		name: 'Scale',
		lines: ['Select geometry, then drag a grip.', 'Corner grips scale uniformly, face grips one axis.', 'Type a factor (or dimension) + Enter.'],
		modifiers: ['Ctrl: scale about center', 'Negative factor mirrors'],
	},
	offset: {
		name: 'Offset',
		lines: ['Click a face, move inside/outside, click.', 'Type a distance + Enter (negative flips side).', 'Double-click repeats the last offset.'],
	},
	tapemeasure: {
		name: 'Tape Measure',
		lines: ['Click an edge, then a point: parallel guide line.', 'Click a vertex, then a point: guide point.', 'Click two vertices, then type a length to rescale the model.'],
		modifiers: ['Ctrl: measure only (no guides)'],
	},
	protractor: {
		name: 'Protractor',
		lines: ['Hover a face to orient, click the vertex.', 'Click the base direction, then the angle.', 'Places an angular guide line; type degrees for exact.'],
		modifiers: ['Shift: 15° snap'],
	},
	axes: {
		name: 'Axes',
		lines: ['Click the new origin.', 'Click the red (X) direction, then green (Y).', 'Tools and axis locks follow the new axes.'],
	},
	dimension: {
		name: 'Dimension',
		lines: ['Click two points to measure.', 'Move to offset the dimension line, click to place.', 'Double-click the label (Select tool) to edit text.'],
	},
	text: {
		name: 'Text',
		lines: ['Click an entity or point to anchor the note.', 'Move to position the label, click, then type.'],
	},
	threedtext: {
		name: '3D Text',
		lines: ['Click a face or the ground.', 'Type the text — it extrudes as a component.'],
	},
	sectionplane: {
		name: 'Section Plane',
		lines: ['Hover to glue the plane to a face.', 'Click to place — the cut activates immediately.', 'Double-click a plane widget to toggle its cut.'],
	},
	orbit: {
		name: 'Orbit',
		lines: ['Drag to orbit the camera.', 'Middle-drag orbits in any tool.'],
		modifiers: ['Shift+drag: pan'],
	},
	pan: {
		name: 'Pan',
		lines: ['Drag to slide the view.', 'Works in locked orthographic views.'],
	},
	zoomwindow: {
		name: 'Zoom Window',
		lines: ['Drag a rectangle around the region to frame.', 'Release to zoom to it.'],
	},
	walk: {
		name: 'Walk',
		lines: ['Drag up/down to walk forward/back.', 'Drag sideways to turn.', 'Eye height stays constant.'],
		modifiers: ['Shift+drag: slide sideways/vertically'],
	},
	lookaround: {
		name: 'Look Around',
		lines: ['Drag to turn your head from a fixed eye point.', 'Type a height + Enter to set eye height.'],
	},
	positioncamera: {
		name: 'Position Camera',
		lines: ["Click a point to stand there (eye at 66\").", 'Click-drag to also set the facing direction.', 'Switches to Look Around after placing.'],
	},
}

export const Instructor: React.FC = () => {
	const visible = useUIStore((s) => s.instructorVisible)
	const activeTool = useToolStore((s) => s.activeTool)
	const [collapsed, setCollapsed] = useState(false)

	if (!visible) return null
	const help = TOOL_HELP[activeTool]
	if (!help) return null

	return (
		<div
			className='absolute bottom-3 right-3 w-72 rounded-lg border border-panel-border bg-panel-bg/95 backdrop-blur-md shadow-xl text-xs select-none overflow-hidden'
			onMouseDown={(e) => e.stopPropagation()}
			onPointerDown={(e) => e.stopPropagation()}
			onDoubleClick={(e) => e.stopPropagation()}
			onContextMenu={(e) => e.stopPropagation()}>
			<div className='flex items-center gap-2 px-3 py-2 bg-item-hover/60 border-b border-panel-border'>
				<GraduationCap size={13} className='text-accent-main shrink-0' />
				<span className='flex-1 font-semibold text-text-main truncate'>{help.name}</span>
				<button
					className='text-text-muted hover:text-text-main cursor-pointer'
					title={collapsed ? 'Expand' : 'Collapse'}
					onClick={() => setCollapsed((c) => !c)}>
					{collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
				</button>
				<button
					className='text-text-muted hover:text-text-main cursor-pointer'
					title='Hide Instructor (Window → Instructor)'
					onClick={() => useUIStore.getState().toggleInstructor()}>
					<X size={13} />
				</button>
			</div>
			{!collapsed && (
				<div className='px-3 py-2.5 flex flex-col gap-2'>
					<ul className='flex flex-col gap-1 text-text-main'>
						{help.lines.map((line, i) => (
							<li key={i} className='flex gap-1.5'>
								<span className='text-accent-main shrink-0'>•</span>
								<span>{line}</span>
							</li>
						))}
					</ul>
					{help.modifiers && help.modifiers.length > 0 && (
						<div className='pt-1.5 border-t border-panel-border/60 flex flex-col gap-1 text-text-muted'>
							{help.modifiers.map((m, i) => (
								<div key={i}>{m}</div>
							))}
						</div>
					)}
				</div>
			)}
		</div>
	)
}
