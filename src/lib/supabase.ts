import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey)

if (!isSupabaseConfigured) {
  // eslint-disable-next-line no-console
  console.error(
    'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY. Copy .env.example to .env and fill in your Supabase project values.'
  )
}

// createClient() validates its URL synchronously and throws on a missing or
// malformed one, which would otherwise crash the whole app at import time
// before any UI -- including a helpful setup message -- could render. Fall
// back to a syntactically valid placeholder so the module always loads; the
// UI checks isSupabaseConfigured separately and never issues real calls in
// that case.
// Password-reset emails land here with their result in the URL hash. The client
// consumes that hash while it initializes, so note what kind of link it was
// before that happens.
const landingParams = new URLSearchParams(window.location.hash.replace(/^#\/?/, ''))
export const openedFromRecoveryLink = landingParams.get('type') === 'recovery'
export const authLinkError = landingParams.get('error_description')

export const supabase = createClient(
  isSupabaseConfigured ? supabaseUrl : 'https://placeholder.supabase.co',
  isSupabaseConfigured ? supabaseAnonKey : 'placeholder-anon-key',
  {
    auth: {
      // Both this app and the workout tracker are served from the same
      // github.io origin and share a Supabase project, so the default storage
      // key (sb-<project-ref>-auth-token) would make them share one login.
      storageKey: 'sb-nanny-ledger-auth',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  }
)
