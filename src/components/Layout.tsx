import { useEffect, useRef } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { Icon, type IconName } from './Icon'
import { useHousehold } from '../context/HouseholdContext'

interface Tab {
  to: string
  label: string
  icon: IconName
}

const PARENT_TABS: Tab[] = [
  { to: '/', label: 'Home', icon: 'home' },
  { to: '/time', label: 'Time', icon: 'clock' },
  { to: '/calendar', label: 'Calendar', icon: 'calendar' },
  { to: '/pay', label: 'Pay', icon: 'pay' },
  { to: '/more', label: 'More', icon: 'more' },
]

const NANNY_TABS: Tab[] = [
  { to: '/', label: 'Home', icon: 'home' },
  { to: '/time', label: 'Time', icon: 'clock' },
  { to: '/pto', label: 'PTO', icon: 'leave' },
  { to: '/pay', label: 'Pay', icon: 'pay' },
  { to: '/more', label: 'More', icon: 'more' },
]

export function Layout() {
  const { isNanny } = useHousehold()
  const tabs = isNanny ? NANNY_TABS : PARENT_TABS
  const { pathname } = useLocation()
  const mainRef = useRef<HTMLElement>(null)

  // Every page shares this scroll area, so a new page would otherwise open
  // partway down.
  useEffect(() => {
    mainRef.current?.scrollTo(0, 0)
  }, [pathname])

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col overflow-hidden bg-gray-50 pt-[env(safe-area-inset-top)] dark:bg-gray-900">
      <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto pb-12">
        <Outlet />
      </main>
      {/* The dock is pinned to the TRUE bottom of the screen with
          position:fixed/bottom:0 -- the one anchor iOS gets right in an
          installed home-screen app (viewport heights and the fixed-positioning
          containing block can stop short of the real screen edge).

          The tab row sits flush on that bottom edge: we intentionally do NOT
          add padding-bottom: env(safe-area-inset-bottom). Reserving the home
          indicator's safe area just floats the icons up and reads as a gap
          below the dock; keeping the icons at the very bottom is the requested
          look, and they clear the translucent home indicator fine. */}
      <nav
        className="fixed inset-x-0 bottom-0 z-10 mx-auto max-w-md border-t border-gray-200 bg-white/95 backdrop-blur dark:border-gray-800 dark:bg-gray-900/95"
      >
        {/* Belt-and-suspenders: extend the dock's background below its own box
            so the bottom edge stays covered even in the unlikely case bottom:0
            itself lands a few px short. Clipped off-screen when it doesn't. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-full h-40 bg-white/95 dark:bg-gray-900/95"
        />
        {/* Fixed row height keeps the bar identically sized on every tab,
            whichever tab is selected. */}
        <div className="flex h-12">
          {tabs.map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.to === '/'}
              className={({ isActive }) =>
                `flex h-full flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                  isActive ? 'text-gray-900 dark:text-gray-50' : 'text-gray-500 dark:text-gray-400'
                }`
              }
            >
              {({ isActive }) => (
                <>
                  <span
                    className={`flex h-6 w-8 items-center justify-center rounded-full ${
                      isActive ? 'bg-gray-100 dark:bg-gray-800' : ''
                    }`}
                  >
                    <Icon name={tab.icon} />
                  </span>
                  <span className="leading-none">{tab.label}</span>
                </>
              )}
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  )
}
