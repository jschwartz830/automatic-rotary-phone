import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useAuth } from './AuthContext'
import { useHousehold } from './HouseholdContext'
import { useCaregivers } from '../lib/useCaregivers'
import { caregiverColor, type CaregiverColor } from '../lib/caregiverColors'
import type { CaregiverProfile } from '../lib/types'

// One caregiver list and one "who am I looking at" selection shared by every
// tab, so switching Time -> Calendar -> Pay keeps the same nanny selected
// instead of each screen resetting to the default caregiver.
interface SelectedCaregiverContextValue {
  caregivers: CaregiverProfile[]
  defaultCaregiverId: string | null
  hasCustomOrder: boolean
  setCaregiverOrder: (ids: string[]) => void
  caregiversLoading: boolean
  refreshCaregivers: () => Promise<void>
  selectedCaregiverId: string | null
  selectedCaregiver: CaregiverProfile | null
  setSelectedCaregiverId: (id: string) => void
  colorFor: (caregiverId: string) => CaregiverColor
}

const SelectedCaregiverContext = createContext<SelectedCaregiverContextValue | undefined>(undefined)

function storageKey(householdId: string): string {
  return `nannager:selected-caregiver:${householdId}`
}

function readStored(householdId: string | undefined): string | null {
  if (!householdId) return null
  try {
    return localStorage.getItem(storageKey(householdId))
  } catch {
    return null
  }
}

function readOrder(key: string | null): string[] | null {
  if (!key) return null
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    return Array.isArray(value) && value.every((id) => typeof id === 'string') ? value : null
  } catch {
    return null
  }
}

function orderCaregivers(caregivers: CaregiverProfile[], order: string[] | null): CaregiverProfile[] {
  if (!order) return caregivers
  const positions = new Map(order.map((id, index) => [id, index]))
  // Newly added caregivers follow the saved order, alphabetically.
  return [...caregivers].sort((a, b) =>
    (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length)
  )
}

function defaultCaregiver(caregivers: CaregiverProfile[]) {
  return caregivers.find((c) => c.employment_status === 'active') ?? caregivers[0]
}

export function SelectedCaregiverProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const { household, isNanny, caregiverProfile } = useHousehold()
  const householdId = household?.id
  const { caregivers: nameOrdered, loading: caregiversLoading, refresh: refreshCaregivers } = useCaregivers(householdId)
  const preferenceKey = user && householdId ? `nannager:caregiver-order:${user.id}:${householdId}` : null
  const [orders, setOrders] = useState<Record<string, string[]>>({})
  const [selections, setSelections] = useState<Record<string, string | null>>({})
  const savedOrder = useMemo(() => readOrder(preferenceKey), [preferenceKey])
  const order = !isNanny && preferenceKey ? orders[preferenceKey] ?? savedOrder : null
  const caregivers = useMemo(() => orderCaregivers(nameOrdered, order), [nameOrdered, order])
  const defaultCaregiverId = defaultCaregiver(caregivers)?.id ?? null

  const setSelectedCaregiverId = useCallback((id: string) => {
    if (!preferenceKey || !householdId || isNanny) return
    setSelections((current) => ({ ...current, [preferenceKey]: id }))
    if (order) return
    try {
      localStorage.setItem(storageKey(householdId), id)
    } catch {
      // In-memory selection still works when browser storage is blocked.
    }
  }, [preferenceKey, householdId, isNanny, order])

  const setCaregiverOrder = useCallback((ids: string[]) => {
    if (!preferenceKey || isNanny || nameOrdered.some((c) => c.household_id !== householdId)) return
    const nextDefault = defaultCaregiver(orderCaregivers(nameOrdered, ids))?.id ?? null
    if (nextDefault !== defaultCaregiverId) {
      setSelections((current) => ({ ...current, [preferenceKey]: null }))
    }
    setOrders((current) => ({ ...current, [preferenceKey]: ids }))
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(ids))
    } catch {
      // In-memory ordering still works when browser storage is blocked.
    }
  }, [preferenceKey, householdId, isNanny, nameOrdered, defaultCaregiverId])

  const storedId = preferenceKey && preferenceKey in selections
    ? selections[preferenceKey]
    : order ? null : readStored(householdId)
  const selectedCaregiverId = isNanny
    ? caregiverProfile?.id ?? null
    : caregivers.some((c) => c.id === storedId) ? storedId : defaultCaregiverId

  const value = useMemo<SelectedCaregiverContextValue>(() => {
    const ids = nameOrdered.map((c) => c.id)
    return {
      caregivers,
      defaultCaregiverId,
      hasCustomOrder: order !== null,
      setCaregiverOrder,
      caregiversLoading,
      refreshCaregivers,
      selectedCaregiverId,
      selectedCaregiver:
        caregivers.find((c) => c.id === selectedCaregiverId) ?? (isNanny ? caregiverProfile : null),
      setSelectedCaregiverId,
      colorFor: (id: string) => caregiverColor(id, ids),
    }
  }, [nameOrdered, caregivers, defaultCaregiverId, order, setCaregiverOrder, caregiversLoading, refreshCaregivers,
    selectedCaregiverId, isNanny, caregiverProfile, setSelectedCaregiverId])

  return <SelectedCaregiverContext.Provider value={value}>{children}</SelectedCaregiverContext.Provider>
}

export function useSelectedCaregiver() {
  const ctx = useContext(SelectedCaregiverContext)
  if (!ctx) throw new Error('useSelectedCaregiver must be used within SelectedCaregiverProvider')
  return ctx
}
