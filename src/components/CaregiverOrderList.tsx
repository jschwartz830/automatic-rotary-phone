import {
  closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Link } from 'react-router-dom'
import { useSelectedCaregiver } from '../context/SelectedCaregiverContext'
import type { CaregiverProfile } from '../lib/types'
import { StatusChip } from './StatusChip'

function CaregiverRow({ caregiver, isDefault, reorderable }: {
  caregiver: CaregiverProfile
  isDefault: boolean
  reorderable: boolean
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: caregiver.id, disabled: !reorderable })

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`relative flex items-center rounded-xl border border-gray-100 bg-white dark:border-gray-700 dark:bg-gray-800 ${isDragging ? 'z-10 shadow-lg' : ''}`}
    >
      {reorderable && (
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          aria-label={`Reorder ${caregiver.name}`}
          className="min-h-11 min-w-11 touch-none cursor-grab rounded-l-xl text-lg text-gray-500 active:cursor-grabbing dark:text-gray-400"
        >
          <span aria-hidden="true">⠿</span>
        </button>
      )}
      <Link
        to={`/caregiver/${caregiver.id}`}
        className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl p-3 text-left active:bg-gray-50 dark:active:bg-gray-900"
      >
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">{caregiver.name}</p>
          {caregiver.default_hourly_rate != null && (
            <p className="text-xs text-gray-500 dark:text-gray-400">${caregiver.default_hourly_rate.toFixed(2)}/hr</p>
          )}
          {isDefault && <p className="text-xs font-medium text-gray-600 dark:text-gray-300">Default</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusChip status={caregiver.employment_status} />
          <span aria-hidden="true" className="text-gray-300 dark:text-gray-600">›</span>
        </div>
      </Link>
    </li>
  )
}

export function CaregiverOrderList() {
  const { caregivers, caregiversLoading, defaultCaregiverId, setCaregiverOrder } = useSelectedCaregiver()
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const ids = caregivers.map((caregiver) => caregiver.id)
  const reorderable = !caregiversLoading && caregivers.length > 1

  function handleDragEnd({ active, over }: DragEndEvent) {
    if (!reorderable || !over || active.id === over.id) return
    const from = ids.findIndex((id) => id === active.id)
    const to = ids.findIndex((id) => id === over.id)
    if (from >= 0 && to >= 0) setCaregiverOrder(arrayMove(ids, from, to))
  }

  if (caregivers.length === 0) {
    return <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">{caregiversLoading ? 'Loading caregivers…' : 'No caregivers yet.'}</p>
  }

  const position = (id: string | number) => ids.findIndex((caregiverId) => caregiverId === id) + 1
  const name = (id: string | number) => caregivers.find((caregiver) => caregiver.id === id)?.name ?? 'Caregiver'

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={handleDragEnd}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) => `Picked up ${name(active.id)}, position ${position(active.id)} of ${ids.length}.`,
          onDragOver: ({ active, over }) => over ? `${name(active.id)} moved to position ${position(over.id)}.` : undefined,
          onDragEnd: ({ active, over }) => `Placed ${name(active.id)} at position ${position(over?.id ?? active.id)}.`,
          onDragCancel: ({ active }) => `Reordering canceled for ${name(active.id)}.`,
        },
      }}
    >
      {reorderable && (
        <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
          Drag to reorder. The first active caregiver is the default.
        </p>
      )}
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul className="mb-3 space-y-2">
          {caregivers.map((caregiver) => (
            <CaregiverRow
              key={caregiver.id}
              caregiver={caregiver}
              isDefault={caregiver.id === defaultCaregiverId}
              reorderable={reorderable}
            />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  )
}
