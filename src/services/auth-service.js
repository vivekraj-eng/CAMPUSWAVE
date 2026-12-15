import { supabase, isSupabaseConfigured } from './supabase';

export const OWNER_EMAIL = 'jalagadugulavivekraj@gmail.com';

/**
 * Normalizes email address for consistent comparison and storage.
 * @param {string} email
 * @returns {string} Trimmed, lowercase email
 */
export function normalizeEmail(email) {
  return email ? email.trim().toLowerCase() : '';
}

/**
 * Derives the optimal redirect destination for authentication emails.
 * Handles desktop localhost, mobile LAN access, and optional environment overrides.
 * @param {string} [path='/login']
 * @returns {string|undefined}
 */
export function getAuthRedirectUrl(path = '/login') {
  if (typeof window === 'undefined') return undefined;

  // Always prefer the active browser origin so email confirmations and password
  // recovery links return to the exact origin where localStorage/PKCE state lives.
  const currentOrigin = window.location.origin ? window.location.origin.replace(/\/$/, '') : '';
  const envAppUrl = import.meta.env.VITE_APP_URL ? import.meta.env.VITE_APP_URL.trim().replace(/\/$/, '') : '';
  const baseOrigin = currentOrigin || envAppUrl;

  if (!baseOrigin) return undefined;

  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${baseOrigin}${cleanPath}`;
}

/**
 * Authentication Service
 * Strictly interfaces with Supabase Auth and database authorization.
 * Zero demo users, zero mock sessions, zero stored passwords.
 */
export const authService = {
  /**
   * Synchronizes authorized staff role via RPC and fetches the authoritative profile.
   * @param {string} userId
   * @returns {Promise<Object|null>}
   */
  async syncAndGetProfile(userId) {
    if (!isSupabaseConfigured || !userId) {
      return null;
    }

    try {
      const { error: rpcError } = await supabase.rpc('sync_authorized_staff_role');
      if (rpcError) {
        console.warn('Role synchronization note:', rpcError.message);
      }
    } catch (rpcErr) {
      console.warn('Role synchronization exception:', rpcErr.message);
    }

    return await this.getProfile(userId);
  },

  /**
   * Retrieves the current Supabase session, validates it against Auth server when online,
   * and loads the associated user profile.
   * @returns {Promise<{ session: Object|null, user: Object|null, profile: Object|null }>}
   */
  async getSession() {
    if (!isSupabaseConfigured) {
      return { session: null, user: null, profile: null };
    }

    try {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error || !session?.user) {
        return { session: null, user: null, profile: null };
      }

      // Verify the JWT is still valid on the server (catches deleted/revoked users)
      const { data: userData, error: userError } = await supabase.auth.getUser();
      if (userError) {
        const status = userError.status;
        if (status === 401 || status === 403 || userError.code === 'user_not_found') {
          await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
          return { session: null, user: null, profile: null };
        }
      }

      const verifiedUser = userData?.user || session.user;
      const profile = await this.syncAndGetProfile(verifiedUser.id);
      return { session, user: verifiedUser, profile };
    } catch (err) {
      console.warn('Session verification exception:', err.message);
      return { session: null, user: null, profile: null };
    }
  },

  /**
   * Fetches the user's authoritative profile record from public.profiles.
   * @param {string} userId - UUID of user
   * @returns {Promise<Object|null>}
   */
  async getProfile(userId) {
    if (!isSupabaseConfigured || !userId) {
      return null;
    }

    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (error) {
        console.warn('Profile fetch error:', error.message);
        return null;
      }
      return data;
    } catch (err) {
      console.warn('Profile query exception:', err.message);
      return null;
    }
  },

  /**
   * Real Supabase email/password authentication.
   * @param {string} email
   * @param {string} password
   * @returns {Promise<{ user: Object|null, profile: Object|null, session: Object|null, error: Error|null }>}
   */
  async signIn(email, password) {
    const normEmail = normalizeEmail(email);

    if (!isSupabaseConfigured) {
      return {
        user: null,
        profile: null,
        session: null,
        error: new Error('Supabase is not configured. Please supply VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.')
      };
    }

    if (!normEmail || !password) {
      return {
        user: null,
        profile: null,
        session: null,
        error: new Error('Please enter both email and password.')
      };
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email: normEmail,
      password
    });

    if (error) {
      return { user: null, profile: null, session: null, error };
    }

    const profile = await this.syncAndGetProfile(data.user.id);
    return { user: data.user, profile, session: data.session, error: null };
  },

  /**
   * Real Supabase account creation.
   * Role is NEVER submitted by frontend; database trigger defaults to student or checks authorized_staff.
   * @param {string} email
   * @param {string} password
   * @param {string} fullName
   * @returns {Promise<{ user: Object|null, profile: Object|null, session: Object|null, requiresVerification: boolean, error: Error|null }>}
   */
  async signUp(email, password, fullName) {
    const normEmail = normalizeEmail(email);
    const cleanName = fullName ? fullName.trim() : '';

    if (!isSupabaseConfigured) {
      return {
        user: null,
        profile: null,
        session: null,
        requiresVerification: false,
        error: new Error('Supabase is not configured. Please supply VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.')
      };
    }

    if (!normEmail || !password || !cleanName) {
      return {
        user: null,
        profile: null,
        session: null,
        requiresVerification: false,
        error: new Error('Full name, email, and password are required for registration.')
      };
    }

    const emailRedirectTo = getAuthRedirectUrl('/login');

    const { data, error } = await supabase.auth.signUp({
      email: normEmail,
      password,
      options: {
        data: { full_name: cleanName },
        emailRedirectTo
      }
    });

    if (error) {
      return { user: null, profile: null, session: null, requiresVerification: false, error };
    }

    // Supabase returns a user with empty identities array when email is already registered
    // and email confirmation / anti-enumeration is enabled.
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      return {
        user: null,
        profile: null,
        session: null,
        requiresVerification: false,
        error: new Error('An account with this email already exists. Please sign in or reset your password.')
      };
    }

    // If email confirmation is enabled in Supabase, session is null
    const requiresVerification = !data.session && Boolean(data.user);

    if (data.session && data.user) {
      const profile = await this.syncAndGetProfile(data.user.id);
      return { user: data.user, profile, session: data.session, requiresVerification: false, error: null };
    }

    return {
      user: data.user,
      profile: null,
      session: null,
      requiresVerification,
      error: null
    };
  },

  /**
   * Signs out the authenticated user from Supabase.
   * @returns {Promise<{ error: Error|null }>}
   */
  async signOut() {
    if (!isSupabaseConfigured) {
      return { error: null };
    }
    const res = await supabase.auth.signOut();
    if (res?.error) {
      await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    }
    return res;
  },

  /**
   * Sends a real Supabase password recovery email.
   * @param {string} email
   * @returns {Promise<{ data: Object|null, error: Error|null }>}
   */
  async resetPassword(email) {
    const normEmail = normalizeEmail(email);

    if (!isSupabaseConfigured) {
      return { data: null, error: new Error('Supabase is not configured.') };
    }

    if (!normEmail) {
      return { data: null, error: new Error('Please enter your email address.') };
    }

    const redirectTo = getAuthRedirectUrl('/login?type=recovery');
    return await supabase.auth.resetPasswordForEmail(normEmail, {
      redirectTo
    });
  },

  /**
   * Updates user password during password recovery or profile update.
   * @param {string} newPassword
   * @returns {Promise<{ data: Object|null, error: Error|null }>}
   */
  async updatePassword(newPassword) {
    if (!isSupabaseConfigured) {
      return { data: null, error: new Error('Supabase is not configured.') };
    }

    if (!newPassword || newPassword.length < 6) {
      return { data: null, error: new Error('Password must be at least 6 characters long.') };
    }

    return await supabase.auth.updateUser({
      password: newPassword
    });
  },

  /**
   * Resends signup email confirmation for unverified accounts.
   * @param {string} email
   * @returns {Promise<{ data: Object|null, error: Error|null }>}
   */
  async resendVerification(email) {
    const normEmail = normalizeEmail(email);

    if (!isSupabaseConfigured) {
      return { data: null, error: new Error('Supabase is not configured.') };
    }

    if (!normEmail) {
      return { data: null, error: new Error('Please enter your email address.') };
    }

    const emailRedirectTo = getAuthRedirectUrl('/login');

    return await supabase.auth.resend({
      type: 'signup',
      email: normEmail,
      options: {
        emailRedirectTo
      }
    });
  }
};
