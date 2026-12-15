import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { authService } from '../services/auth-service';
import { supabase, isSupabaseConfigured } from '../services/supabase';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [session, setSession] = useState(null);
  const [profile, setProfile] = useState(null);
  const [isRecovery, setIsRecovery] = useState(false);
  const [loading, setLoading] = useState(true);

  const isMountedRef = useRef(true);
  const syncSeqRef = useRef(0);
  const inFlightActionRef = useRef(false);

  const clearRecovery = useCallback(() => {
    setIsRecovery(false);
  }, []);

  const commitSessionState = useCallback(
    async (nextSession, { verifyUser = false, syncRole = true, recovery = null } = {}) => {
      const seq = ++syncSeqRef.current;

      if (!nextSession?.user) {
        if (isMountedRef.current && seq === syncSeqRef.current) {
          setSession(null);
          setUser(null);
          setProfile(null);
          if (recovery !== null) setIsRecovery(recovery);
          setLoading(false);
        }
        return;
      }

      let activeUser = nextSession.user;

      if (verifyUser) {
        try {
          const { data: userData, error: userError } = await supabase.auth.getUser();
          if (userError) {
            const status = userError.status;
            if (status === 401 || status === 403 || userError.code === 'user_not_found') {
              await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
              if (isMountedRef.current && seq === syncSeqRef.current) {
                setSession(null);
                setUser(null);
                setProfile(null);
                setIsRecovery(false);
                setLoading(false);
              }
              return;
            }
          } else if (userData?.user) {
            activeUser = userData.user;
          }
        } catch (err) {
          console.warn('User verification warning:', err);
        }
      }

      let resolvedProfile = null;
      try {
        resolvedProfile = syncRole
          ? await authService.syncAndGetProfile(activeUser.id)
          : await authService.getProfile(activeUser.id);
      } catch (err) {
        console.warn('Profile resolution exception:', err);
      }

      if (!isMountedRef.current || seq !== syncSeqRef.current) {
        return;
      }

      setSession(nextSession);
      setUser(activeUser);
      setProfile(resolvedProfile);
      if (recovery !== null) setIsRecovery(recovery);
      setLoading(false);
    },
    []
  );

  const refreshSession = useCallback(async () => {
    const seq = ++syncSeqRef.current;
    try {
      const { session: currentSession, user: currentUser, profile: currentProfile } =
        await authService.getSession();
      if (isMountedRef.current && seq === syncSeqRef.current) {
        setSession(currentSession);
        setUser(currentUser);
        setProfile(currentProfile);
      }
    } catch (err) {
      console.warn('Session load error:', err);
    } finally {
      if (isMountedRef.current && seq === syncSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;

    if (!isSupabaseConfigured) {
      setLoading(false);
      return;
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!isMountedRef.current) return;

      switch (event) {
        case 'INITIAL_SESSION':
          commitSessionState(newSession, { verifyUser: true, syncRole: true });
          break;

        case 'PASSWORD_RECOVERY':
          commitSessionState(newSession, { syncRole: true, recovery: true });
          break;

        case 'SIGNED_IN':
          // If signIn/signUp is currently running, it handles state commit atomically
          if (inFlightActionRef.current) {
            break;
          }
          commitSessionState(newSession, { syncRole: true });
          break;

        case 'SIGNED_OUT':
          syncSeqRef.current += 1;
          setSession(null);
          setUser(null);
          setProfile(null);
          setIsRecovery(false);
          setLoading(false);
          break;

        case 'TOKEN_REFRESHED':
          if (newSession?.user) {
            setSession(newSession);
            setUser(newSession.user);
            setLoading(false);
          } else {
            syncSeqRef.current += 1;
            setSession(null);
            setUser(null);
            setProfile(null);
            setLoading(false);
          }
          break;

        case 'USER_UPDATED':
          commitSessionState(newSession, { syncRole: false });
          break;

        default:
          if (newSession?.user) {
            commitSessionState(newSession, { syncRole: false });
          } else {
            setLoading(false);
          }
          break;
      }
    });

    return () => {
      isMountedRef.current = false;
      subscription?.unsubscribe();
    };
  }, [commitSessionState]);

  const signIn = async (email, password) => {
    setLoading(true);
    inFlightActionRef.current = true;
    const seq = ++syncSeqRef.current;
    try {
      const res = await authService.signIn(email, password);
      if (isMountedRef.current && seq === syncSeqRef.current) {
        if (!res.error && res.session) {
          setSession(res.session);
          setUser(res.user);
          setProfile(res.profile);
          setIsRecovery(false);
        }
        setLoading(false);
      }
      return res;
    } catch (err) {
      if (isMountedRef.current && seq === syncSeqRef.current) {
        setLoading(false);
      }
      return { user: null, profile: null, session: null, error: err };
    } finally {
      inFlightActionRef.current = false;
    }
  };

  const signUp = async (email, password, fullName) => {
    setLoading(true);
    inFlightActionRef.current = true;
    const seq = ++syncSeqRef.current;
    try {
      const res = await authService.signUp(email, password, fullName);
      if (isMountedRef.current && seq === syncSeqRef.current) {
        if (!res.error && res.session) {
          setSession(res.session);
          setUser(res.user);
          setProfile(res.profile);
          setIsRecovery(false);
        }
        setLoading(false);
      }
      return res;
    } catch (err) {
      if (isMountedRef.current && seq === syncSeqRef.current) {
        setLoading(false);
      }
      return { user: null, profile: null, session: null, requiresVerification: false, error: err };
    } finally {
      inFlightActionRef.current = false;
    }
  };

  const signOut = async () => {
    setLoading(true);
    syncSeqRef.current += 1;
    await authService.signOut();
    if (isMountedRef.current) {
      setSession(null);
      setUser(null);
      setProfile(null);
      setIsRecovery(false);
      setLoading(false);
    }
  };

  const resetPassword = async (email) => {
    return await authService.resetPassword(email);
  };

  const updatePassword = async (newPassword) => {
    const res = await authService.updatePassword(newPassword);
    if (!res?.error) {
      setIsRecovery(false);
    }
    return res;
  };

  const resendVerification = async (email) => {
    return await authService.resendVerification(email);
  };

  // Authoritative role resolved exclusively from database profile
  const role = profile?.role || 'student';

  const value = {
    user,
    session,
    profile,
    role,
    isRecovery,
    clearRecovery,
    loading,
    isAuthenticated: Boolean(user && session),
    signIn,
    signUp,
    signOut,
    resetPassword,
    updatePassword,
    resendVerification,
    refreshSession
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
